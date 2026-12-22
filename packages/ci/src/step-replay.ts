/**
 * Replays a whole step by what its commands read (see trace.ts for one command's trace).
 *
 * A step whose every command ran traced and cacheable keeps one record: each file its commands
 * read and folder they listed (minus what an earlier command in the step wrote), every file
 * they wrote, their output in order, the value the step returned and the approval it passed.
 * The record is keyed by the step's id, its body's source and the keyed variables. When a later
 * run reaches the step's first own operation and every input still matches, the step restores
 * the files, prints the output and returns the value, without running a command, asking for
 * the approval or resolving a secret.
 */
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { copyFileSync, existsSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, isAbsolute, join, relative, resolve } from "node:path"
import * as Supersede from "./supersede.ts"
import * as Trace from "./trace.ts"

/** One traced command a running step finished: its record, or undefined when it can't be cached. */
export interface StepCommand {
  readonly root: string
  readonly record: Trace.TraceRecord | undefined
  readonly stdout: string
  readonly stderr: string
}

/** A stored step. Paths are relative to the cache root; output and values are inline. */
export interface StepRecord {
  /** 8: Git data, files outside the checkout, installed files, every listed folder and the variables it read
   * are recorded, and nothing else changed a file while it ran. Older records may
   * hide an input, so they never replay. */
  readonly version: 8
  readonly files: Readonly<Record<string, string | null>>
  readonly dirs: Readonly<Record<string, ReadonlyArray<string> | null>>
  readonly outputs: Readonly<Record<string, string>>
  /** The outputs that were there before the step ran (see `Trace.beforeRun`). */
  readonly replaced: ReadonlyArray<string>
  readonly folders: ReadonlyArray<string>
  /** Each command, as written, and what it printed, in order. */
  readonly output: ReadonlyArray<{ readonly command: string; readonly stdout: string; readonly stderr: string }>
  /** The variables the step read, by name (see `recordVariables`). */
  readonly variables: Readonly<Record<string, string | null>>
  readonly value: StoredValue
}

/** A variable a step declared: a secret counts by its name only, so its value isn't kept here. */
export interface VariableRead {
  readonly secret: boolean
  readonly value: string | undefined
}

export const secretVariable = "secret"

/** Plain values by this machine's keyed hash, unset ones as null, and secrets by name only: nothing of a secret is stored. */
export const recordVariables = (reads: ReadonlyMap<string, VariableRead>): Record<string, string | null> =>
  Object.fromEntries([...reads].map(([name, { secret, value }]) =>
    [name, secret ? secretVariable : value === undefined ? null : Trace.keyed(value)]))

/** The first variable that isn't as the recorded run read it. A secret counts by its name only. */
export const changedVariable = (recorded: Readonly<Record<string, string | null>>, env: NodeJS.ProcessEnv): string | undefined =>
  Object.keys(recorded).find(name => {
    const value = env[name]
    return recorded[name] !== secretVariable && (value === undefined ? null : Trace.keyed(value)) !== recorded[name]
  })

/** What a step returned: nothing, JSON, or a local workspace relative to the cache root. */
export type StoredValue =
  | { readonly kind: "undefined" }
  | { readonly kind: "json"; readonly json: unknown }
  | { readonly kind: "workspace"; readonly path: string }

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex")

/**
 * A step's key: its id and source, the workflow's module graph and the keyed variables, and for an
 * event that is not about Git (a flag, an alert, a reaction, a webhook) the event itself: its payload
 * is an input, so each delivery runs once and only a retry of the same delivery replays. Undefined
 * when a credential is set without the account it acts for, so no step replays or records.
 */
export const stepKey = (stepId: string, source: string, modules: string, env: NodeJS.ProcessEnv, event?: string): string | undefined =>
  Trace.accountKnown(env)
    ? sha256(JSON.stringify({ stepId, source, modules, env: Trace.keyedVariables(env), platform: `${process.platform}-${process.arch}`,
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
    files.set(key, sha256(text))
    for (const match of text.matchAll(specifiers)) {
      const specifier = match[1] ?? match[2] ?? match[3]!
      if (!specifier.startsWith(".") && !isAbsolute(specifier)) continue
      const base = resolve(dirname(path), specifier)
      const found = extensions.map(extension => base + extension).find(candidate => existsSync(candidate) && statSync(candidate).isFile())
      visit(found ?? base)
    }
  }
  visit(resolve(entry))
  return sha256(JSON.stringify([...files.keys()].sort().map(key => [key, files.get(key)])))
}

/**
 * The inputs and outputs of a step's commands, or undefined when the step can't be replayed:
 * it ran no command, or one of them wasn't cached or ran under another root. A string names a file that
 * something else changed while the step ran: one command read or left it one way, and it was another
 * way for a later command, or at the end.
 */
export const combine = (root: string, commands: ReadonlyArray<StepCommand>) => {
  if (commands.length === 0) return undefined
  const files: Record<string, string | null> = {}
  const dirs: Record<string, ReadonlyArray<string> | null> = {}
  const outputs: Record<string, string> = {}
  const folders = new Set<string>()
  const replaced = new Set<string>()
  // Every file inside a folder a command made is one of its outputs (see Trace.recordRun).
  const written = (path: string) => path in outputs || folders.has(path)
  for (const { record, root: commandRoot } of commands) {
    if (!record || commandRoot !== root) return undefined
    for (const [path, digest] of Object.entries(record.files)) {
      const last = path in outputs ? outputs[path]! : path in files ? files[path]! : undefined
      // Gone after a command wrote it: a later command removed it (the tracer doesn't see that).
      if (last !== undefined && last !== digest && !(path in outputs && digest === null)) return path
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
  return { files, dirs, outputs, replaced: [...replaced], folders: [...folders], output: commands.map(({ record, stdout, stderr }) => ({ command: record!.command, stdout, stderr })) }
}

const stepsDirectory = (root: string) => join(Trace.recordsDirectory(root), "steps")

export const readStep = (root: string, key: string): StepRecord | undefined => {
  try {
    const record = JSON.parse(readFileSync(join(stepsDirectory(root), `${key}.json`), "utf8")) as StepRecord
    return record.version === 8 ? record : undefined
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
  if (!commit) return undefined
  // Git is there and the checkout has a commit, so these only fail on a broken checkout: say why.
  const git = (args: ReadonlyArray<string>, index?: string) =>
    execFileSync("git", args, { cwd: root, encoding: "utf8", ...(index ? { env: { ...process.env, GIT_INDEX_FILE: index } } : {}) }).trim()
  const index = git(["rev-parse", "--path-format=absolute", "--git-path", "index"])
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
    return sha256(JSON.stringify({ key, commit, tree: git(["write-tree"], copy) }))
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

/**
 * Remembers approvals under the cache root, keyed like a step: the request's id and digest, the
 * asking step's source, the workflow's module graph and the keyed variables. Only an approval is
 * ever written. With a credential set and no account, nothing is read or written.
 */
export const approvalStore = (root: string, workflowFile: string) => {
  const directory = join(Trace.recordsDirectory(root), "approvals")
  const key = (request: ApprovalIdentity) => Trace.accountKnown(process.env)
    ? sha256(JSON.stringify({
      id: request.id, key: request.key, source: request.source ?? null,
      modules: moduleGraph(workflowFile, root), env: Trace.keyedVariables(process.env), platform: `${process.platform}-${process.arch}`,
    }))
    : undefined
  return {
    approved: (request: ApprovalIdentity): boolean => {
      const name = key(request)
      return name !== undefined && existsSync(join(directory, `${name}.json`))
    },
    /** Call only after an approval: a refusal is never written. */
    remember: (request: ApprovalIdentity): void => {
      const name = key(request)
      if (!name) return
      // The file is the approval: its name holds everything that identifies it.
      writeFileSync(join(Trace.ensureCacheDirectory(root, "approvals"), `${name}.json`), "")
    },
  }
}
