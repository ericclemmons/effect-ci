/**
 * Replays a whole step by what its commands read (see trace.ts for one command's trace).
 *
 * A step whose every command ran traced and cacheable keeps one record: each file its commands
 * read and folder they listed (minus what an earlier command in the step wrote), every file
 * they wrote, their output in order, the value the step returned and the approval it passed, and what
 * other steps gave it.
 * The record is keyed by the step's id, its body's source and the keyed variables. When a later
 * run reaches the step's first own operation and every input still matches, the step restores
 * the files, prints the output and returns the value, without running a command, asking for
 * the approval or resolving a secret.
 */
import { startedWith } from "./event-inputs.ts"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { copyFileSync, existsSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, isAbsolute, join, relative, resolve } from "node:path"
import * as EventInputs from "./event-inputs.ts"
import type { Event } from "./event.ts"
import * as Supersede from "./supersede.ts"
import * as Trace from "./trace.ts"

/** One traced command a running step finished: its record, or undefined when it can't be cached. */
export interface StepCommand {
  readonly root: string
  readonly record: Trace.TraceRecord | undefined
  readonly stdout: string
  readonly stderr: string
  /** Not a command of the step itself: a file its code read, or what a step it yielded later ran. An input, never printed. */
  readonly silent?: true
}

/** A stored step. Paths are relative to the cache root; output and values are inline. */
export interface StepRecord {
  /** 12: an install's packages count only while they are as it left them. As in 11, its commands saw CI=true, and Git data, files outside the checkout, installed files, every listed folder,
   * what it used of the event and what other steps gave it are recorded, and nothing else changed a file while it
   * ran. Older records may hide an input, so they never replay. */
  readonly version: 14
  readonly files: Readonly<Record<string, string | null>>
  readonly dirs: Readonly<Record<string, ReadonlyArray<string> | null>>
  readonly outputs: Readonly<Record<string, string>>
  /** The outputs that were there before the step ran (see `Trace.beforeRun`). */
  readonly replaced: ReadonlyArray<string>
  readonly folders: ReadonlyArray<string>
  readonly installed?: Trace.Installed
  readonly env?: Readonly<Record<string, string | null>>
  /** Each command, as written, and what it printed, in order. */
  readonly output: ReadonlyArray<{ readonly command: string; readonly stdout: string; readonly stderr: string }>
  /** What the step used of the run's event, by field (event-inputs.ts). */
  readonly event: Readonly<Record<string, string>>
  /** What it had before its first own operation: each step's value by id, as `valueDigest` says it. */
  readonly given: Readonly<Record<string, string>>
  readonly value: StoredValue
}

/** What a step returned: nothing, JSON, or a local workspace relative to the cache root. */
export type StoredValue =
  | { readonly kind: "undefined" }
  | { readonly kind: "json"; readonly json: unknown }
  | { readonly kind: "workspace"; readonly path: string }

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex")

/**
 * A step's key: its id and source, the folder it runs in below the cache's root (without a ci.ts, two packages may
 * have the same script), the workflow's module graph and the keyed variables, and for an
 * event that is not about Git (a flag, an alert, a reaction, a webhook) the event itself: its payload
 * is an input, so each delivery runs once and only a retry of the same delivery replays. Undefined
 * when a credential is set without the account it acts for, so no step replays or records.
 */
export const stepKey = (stepId: string, folder: string, source: string, modules: string, env: NodeJS.ProcessEnv, event?: string): string | undefined =>
  Trace.accountKnown(env)
    ? sha256(JSON.stringify({ stepId, folder, source, modules, env: Trace.keyedVariables(env), platform: `${process.platform}-${process.arch}`,
      ...(event === undefined ? {} : { event }) }))
    : undefined

/** The record of a step's segment: 0 before its first approval, n after its nth. */
export const segmentKey = (key: string, segment: number): string => sha256(`${key}#${segment}`)

const specifiers = /(?:^|[\s;])(?:import|export)\s[^'"`;]*?from\s*["']([^"']+)["']|(?:^|[\s;])import\s*["']([^"']+)["']|import\(\s*["']([^"']+)["']\s*\)/g
const extensions = ["", ".ts", ".tsx", ".mts", ".cts", ".js", ".mjs", ".cjs", "/index.ts", "/index.js"]

/**
 * The digest of a workflow file and every local file it imports, transitively. Package imports are
 * not followed. A local import that doesn't resolve adds nothing until it exists.
 */
export const moduleGraph = (entry: string, root: string): string => {
  const files = modules(entry, root)
  return sha256(JSON.stringify([...files.keys()].sort().map(key => [key, sha256(files.get(key)!)])))
}

/** The text of a file and of every local file it imports. */
export const moduleTexts = (entry: string, root: string): ReadonlyArray<string> => [...modules(entry, root).values()]

/** A file and every local file it imports, by path from `root`, with its text. */
export const modules = (entry: string, root: string): ReadonlyMap<string, string> => {
  const files = new Map<string, string>()
  const visit = (path: string) => {
    const key = relative(root, path)
    if (files.has(key)) return
    let text: string
    try {
      text = readFileSync(path, "utf8")
    } catch {
      // Missing: it adds nothing, so creating it later changes the graph.
      return
    }
    files.set(key, text)
    for (const match of text.matchAll(specifiers)) {
      const specifier = match[1] ?? match[2] ?? match[3]!
      if (!specifier.startsWith(".") && !isAbsolute(specifier)) continue
      const base = resolve(dirname(path), specifier)
      const found = extensions.map(extension => base + extension).find(candidate => existsSync(candidate) && statSync(candidate).isFile())
      visit(found ?? base)
    }
  }
  visit(resolve(entry))
  return files
}

/**
 * The inputs and outputs of a step's commands, or undefined when the step can't be replayed:
 * it ran no command, or one of them wasn't cached or ran under another root. A string names a file that
 * something else changed while the step ran: one command read or left it one way, and it was another
 * way for a later command, or at the end.
 *
 * `whole`: they are one script (`npm run clean && npm run build && …`), so as in the trace of a single command, what it
 * made itself is no input: a `clean` at its start finds the last run's output, and that says nothing about this one.
 */
export const combine = (root: string, commands: ReadonlyArray<StepCommand>, whole = false) => {
  if (!whole && commands.every(({ silent }) => silent)) return undefined
  const files: Record<string, string | null> = {}
  const dirs: Record<string, ReadonlyArray<string> | null> = {}
  const outputs: Record<string, string> = {}
  const folders = new Set<string>()
  const replaced = new Set<string>()
  let installed: Trace.Installed | undefined
  let env: Record<string, string | null> | undefined
  // Every file inside a folder a command made is one of its outputs (see Trace.recordRun).
  const written = (path: string) => path in outputs || folders.has(path)
  for (const { record, root: commandRoot } of commands) {
    if (!record || commandRoot !== root) return undefined
    if (record.env) env = { ...env, ...record.env }
    if (record.installed) installed = { ...record.installed, folders: { ...installed?.folders, ...record.installed.folders } }
    for (const [path, digest] of Object.entries(record.files)) {
      const last = path in outputs ? outputs[path]! : path in files ? files[path]! : undefined
      // Gone after a command wrote it: a later command removed it (the tracer doesn't see that).
      if (last !== undefined && last !== digest && !(path in outputs && digest === null) && !(whole && folders.has(path))) return path
      if (!(path in files) && !written(path)) files[path] = digest
    }
    for (const [path, digest] of Object.entries(record.dirs)) if (!(path in dirs) && !written(path)) dirs[path] = digest
    // The step's first write of a path says whether the path was there before the step.
    for (const path of record.replaced) if (!written(path)) replaced.add(path)
    Object.assign(outputs, record.outputs)
    for (const folder of record.folders ?? []) folders.add(folder)
  }
  for (const [path, digest] of Object.entries(outputs)) {
    const now = Trace.fileDigest(root, path)
    if (now === digest) continue
    // The step made it and removed it again: nothing to restore, and it must be missing as it was before.
    if (now !== null || replaced.has(path)) return path
    delete outputs[path]
    files[path] ??= null
  }
  if (whole) for (const seen of [files, dirs]) for (const path of Object.keys(seen)) if (seen[path] === null && written(path)) delete seen[path]
  const changed = installed && Trace.changedInstall(root, installed)
  if (changed !== undefined) return changed
  // A command ran a program the tracer can't see into: the step must end with the checkout that command ran on.
  if (Trace.wholeCheckout in files && Trace.fileDigest(root, Trace.wholeCheckout) !== files[Trace.wholeCheckout]) return Trace.wholeCheckout
  return { ...(installed ? { installed } : {}), ...(env ? { env } : {}), files, dirs, outputs, replaced: [...replaced], folders: [...folders], output: commands.filter(({ silent }) => !silent).map(({ record, stdout, stderr }) => ({ command: record!.command, stdout, stderr })) }
}

/** The first value that isn't what the recorded step was given, or that only one of them has. */
export const changedValue = (given: Readonly<Record<string, string>>, stored: Readonly<Record<string, string>>): string | undefined =>
  [...new Set([...Object.keys(stored), ...Object.keys(given)])].find(name => given[name] !== stored[name])

const stepsDirectory = (root: string) => join(Trace.recordsDirectory(root), "steps")

export const readStep = (root: string, key: string): StepRecord | undefined => {
  try {
    const record = JSON.parse(readFileSync(join(stepsDirectory(root), `${key}.json`), "utf8")) as StepRecord
    return record.version === 14 ? record : undefined
  } catch {
    return undefined
  }
}

export const writeStep = (root: string, key: string, record: StepRecord): void => {
  const path = join(Trace.ensureCacheDirectory(root, "steps"), `${key}.json`)
  writeFileSync(`${path}.tmp`, JSON.stringify(record))
  renameSync(`${path}.tmp`, path)
}

/**
 * The key of a step that performs no own operation, such as a checkout-only step: its step key, the
 * checked-out commit and the working tree Git would commit (written from a copy of the index, so
 * the checkout's own index is untouched). A new commit or any change to the tree is a new key, so
 * it never matches forever. Undefined outside a Git checkout with a commit.
 */
export const checkoutKey = (root: string, key: string): string | undefined => {
  // The host decides for a check it traces, and reading Git here would tie the check to its commit.
  if (Trace.tracedEnvironment()) return undefined
  const commit = Supersede.headCommit(root)
  return commit && sha256(JSON.stringify({ key, commit, tree: workingTree(root) }))
}

/** The working tree Git would commit, as a hash. */
const workingTree = (root: string): string => {
  // Git is there and the checkout has a commit, so these only fail on a broken checkout: say why.
  const git = (args: ReadonlyArray<string>, index?: string) =>
    execFileSync("git", args, { cwd: root, encoding: "utf8", ...(index ? { env: { ...process.env, GIT_INDEX_FILE: index } } : {}) }).trim()
  // Relative to the root it ran in: only Git 2.31 and later can say it as an absolute path, and Debian 11 has 2.30.
  const index = resolve(root, git(["rev-parse", "--git-path", "index"]))
  const scratch = mkdtempSync(join(tmpdir(), "effect-ci-tree-"))
  try {
    const copy = join(scratch, "index")
    // Starting from the index, Git rehashes only the files that changed. Keep its time: Git
    // rehashes a file changed in the same second as its index only when it can tell, and a copy
    // made now would hide a same-size edit.
    copyFileSync(index, copy)
    const { atime, mtime } = statSync(index)
    utimesSync(copy, atime, mtime)
    git(["add", "-A"], copy)
    return git(["write-tree"], copy)
  } finally {
    rmSync(scratch, { recursive: true })
  }
}

/** Whether an earlier passing run of a step that performs no own operation had this `checkoutKey`. */
export const checkedOut = (root: string, key: string): boolean => existsSync(join(stepsDirectory(root), `${key}.json`))

/** Remembers a passing run of a step that performs no own operation: the file is the record. */
export const rememberCheckout = (root: string, key: string): void =>
  writeFileSync(join(Trace.ensureCacheDirectory(root, "steps"), `${key}.json`), "")

/** What identifies one approval: its stable id, a digest of every request field and the asking step's source. */
export interface ApprovalIdentity {
  readonly id: string
  readonly key: string
  readonly source: string | undefined
}

/** What a step read and wrote, to tell whether it would do the same now. */
export type StepReads = Pick<Trace.TraceRecord, "files" | "dirs" | "outputs" | "replaced" | "folders">

/** What an approval let the run do. */
export interface ApprovedWork {
  /** What the workflow and the steps after the approval used of the event (event-inputs.ts). */
  readonly event: Readonly<Record<string, string>>
  /** What each of those steps read, as far as it's known. */
  readonly reads: ReadonlyArray<StepReads>
  /** `reads` tells all of it. */
  readonly known: boolean
}
interface ApprovalRecord extends ApprovedWork {
  readonly version: 3
  /** The files the person approved, when Git knows them. */
  readonly tree?: string
}

/**
 * Remembers approvals under the cache root, keyed like a step: the request's id and digest, the
 * asking step's source, the workflow's module graph and the keyed variables. Only an approval is
 * ever written. With a credential set and no account, nothing is read or written.
 *
 * An approval counts again only when nothing new would ship: no step after it read something that
 * changed or, when that isn't known (one failed, or can't be traced), no file changed at all.
 */
export const approvalStore = (root: string, workflowFile: string) => {
  const directory = join(Trace.recordsDirectory(root), "approvals")
  const key = (request: ApprovalIdentity) => Trace.accountKnown(startedWith())
    ? sha256(JSON.stringify({
      id: request.id, key: request.key, source: request.source ?? null,
      modules: moduleGraph(workflowFile, root), env: Trace.keyedVariables(startedWith()), platform: `${process.platform}-${process.arch}`,
    }))
    : undefined
  const tree = () => Trace.tracedEnvironment() || !Supersede.headCommit(root) ? undefined : sha256(workingTree(root))
  const read = (name: string | undefined): ApprovalRecord | undefined => {
    try {
      const record = JSON.parse(readFileSync(join(directory, `${name}.json`), "utf8")) as ApprovalRecord
      return record.version === 3 ? record : undefined
    } catch {
      return undefined
    }
  }
  const write = (name: string, record: ApprovalRecord) => {
    const path = join(Trace.ensureCacheDirectory(root, "approvals"), `${name}.json`)
    writeFileSync(`${path}.tmp`, JSON.stringify(record))
    renameSync(`${path}.tmp`, path)
  }
  return {
    approved: (request: ApprovalIdentity, event: Event): boolean => {
      const record = read(key(request))
      return record !== undefined && EventInputs.changedField(event, record.event) === undefined
        && record.reads.every(reads => Trace.changedInput(root, reads) === undefined)
        && (record.known || (record.tree !== undefined && record.tree === tree()))
    },
    /** Call only after an approval, before what it lets the run do: a refusal is never written. */
    remember: (request: ApprovalIdentity, event: Event): void => {
      const name = key(request), files = tree()
      if (name) write(name, { version: 3, event: EventInputs.recordEvent(event, ["*"]), reads: [], known: false, ...(files ? { tree: files } : {}) })
    },
    /** What the run did after it, once it ended. */
    did: (request: ApprovalIdentity, work: ApprovedWork): void => {
      const name = key(request), record = read(name)
      if (name && record && !record.known) write(name, { ...record, ...work })
    },
  }
}
