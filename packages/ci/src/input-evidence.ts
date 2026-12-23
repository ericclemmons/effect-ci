import { execFileSync } from "node:child_process"
import { createHash, sign, verify } from "node:crypto"
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs"
import { join, relative, resolve } from "node:path"
import type { CheckCache, CheckCacheRequest } from "./index.ts"
import { givenVariable, onHost, stepEnvironment } from "./step-environment.ts"
import { cacheRoot } from "./trace.ts"
import { untracedHits } from "./vite-plus.ts"
import * as Effect from "effect/Effect"

import {
  canonical, inputEvidenceMismatch, isInstalledDependency, lockfiles, notInstalledInput, setVariables, writesNothing,
  type EvidenceFileSystem, type InputEvidence, type LockfileEvidence, type PathEvidence, type SignedInputEvidence,
} from "./input-evidence-match.ts"

export * from "./input-evidence-match.ts"

/** What the steps' commands get here. */
const commandVariables = (): NodeJS.ProcessEnv => onHost() ? stepEnvironment(process.env) : process.env

export interface InputEvidenceCheckCacheOptions {
  /** A Git checkout whose notes ref stores the evidence. Push the ref to share it. */
  readonly cwd: string
  readonly privateKey?: string
  readonly publicKey: string
  readonly ref?: string
}

/** Evidence is keyed by what ran, never by commit, so it survives rebases and squashes. */
export const inputEvidenceKey = (request: CheckCacheRequest): string => JSON.stringify({
  command: request.command,
  envNames: request.envNames,
  repository: request.event.source?.kind === "git" ? request.event.source.repository : undefined,
  stepId: request.stepId,
  task: request.trace?.task,
  workflowId: request.workflowId,
})

// Keep the newest records; a check rarely has more live input sets than branches.
const maximumRecords = 20

const sha256 = (value: string | Buffer) => createHash("sha256").update(value).digest("hex")

const git = (cwd: string, args: ReadonlyArray<string>, input?: string): string => execFileSync("git", args, {
  cwd,
  encoding: "utf8",
  input,
  // Notes hold every traced file's digest: often several MB, past the 1 MB default.
  maxBuffer: 256 * 1024 * 1024,
  stdio: ["pipe", "pipe", "ignore"],
}).trim()

// Notes can annotate any object name. Hashing the key gives a stable, commit-free name.
const keyObject = (cwd: string, key: string) => git(cwd, ["hash-object", "--stdin"], key)


interface PlanStep {
  readonly plan?: Plan["plan"]
  readonly cache?: {
    readonly status: string
    readonly baseline?: {
      readonly fingerprint?: {
        readonly env?: ReadonlyArray<string>
        readonly inputs?: Readonly<Record<string,
          | { readonly type: "file"; readonly mayBeMissing?: true }
          | { readonly type: "dir"; readonly entries?: ReadonlyArray<string>; readonly mayBeMissing?: true }
          | { readonly type: "missing" }>>
      }
      readonly outputs?: ReadonlyArray<string> | "notDownloaded"
    }
  }
}

interface Plan {
  readonly version: number
  readonly workspaceRoot: string
  readonly plan: Readonly<Record<string, { readonly steps: ReadonlyArray<PlanStep> }>>
}

/** Every leaf step of a `vp run --dry-run --json -vv` plan. */
const leafSteps = (plan: Plan["plan"]): PlanStep[] => Object.values(plan).flatMap(task =>
  task.steps.flatMap(step => step.plan ? leafSteps(step.plan) : [step]))

const digestFile = (path: string) => sha256(readFileSync(path))

const packageManager = (root: string): string | undefined => {
  try {
    const manifest = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8"))
    if (typeof manifest.packageManager === "string" && manifest.packageManager) return manifest.packageManager
    const engine = manifest.devEngines?.packageManager
    return typeof engine?.name === "string" && typeof engine.version === "string" ? `${engine.name}@${engine.version}` : undefined
  } catch {
    return undefined
  }
}

/** The files that runs which left evidence wrote here, by path, as they wrote them. */
const made = new Map<string, string>()

/** Whether a file Git doesn't track is known to hold nothing but what was made from the commit: such a run
 * wrote it, or the host's install did (it gets no secrets) and nothing changed it since. Any other may hold
 * a secret, a developer's `.env` or what a step given one wrote, so its hash is never published. */
const madeHere = (path: string): boolean => {
  if (made.has(path)) return made.get(path) === digestFile(path)
  const install = givenVariable("EFFECT_CI_INSTALL_TRACE")
  if (!install) return false
  try {
    const { scripts } = JSON.parse(readFileSync(install, "utf8")) as { readonly scripts: ReadonlyArray<{ readonly writes: ReadonlyArray<string> }> }
    return scripts.some(({ writes }) => writes.includes(path)) && statSync(path).mtimeMs <= statSync(install).mtimeMs
  } catch { return false }
}

/** The files Git tracks, and the folders that hold them. */
const trackedFiles = (root: string): ReadonlySet<string> => {
  const tracked = new Set<string>()
  let files: string
  try { files = execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 256 * 1024 * 1024 }) } catch { return tracked }
  for (const file of files.split("\0")) for (let path = file; path && !tracked.has(path); path = path.slice(0, Math.max(0, path.lastIndexOf("/")))) tracked.add(path)
  return tracked
}

/** The lockfile the `node_modules` files came with. */
const lockfileEvidence = (root: string): LockfileEvidence | undefined => {
  for (const [path, manager] of Object.entries(lockfiles)) {
    const absolute = resolve(root, path)
    if (existsSync(absolute))
      return { path, sha256: digestFile(absolute), packageManager: packageManager(root) ?? manager, filesCompared: true }
  }
  return undefined
}

/** Each file and folder of the checkout with its type and mode, but for what is installed. */
const checkoutState = (cwd: string): ReadonlyMap<string, number> => {
  const root = cacheRoot(cwd), state = new Map<string, number>()
  const visit = (folder: string) => {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      if (/^(\.git|\.effect-ci|node_modules)$/.test(entry.name)) continue
      const path = join(folder, entry.name)
      // Another step may be at work beside this one: gone since it was listed.
      const mode = lstatSync(path, { throwIfNoEntry: false })?.mode
      if (mode === undefined) continue
      state.set(path, mode)
      if (entry.isDirectory()) try { visit(path) } catch { /* gone too */ }
    }
  }
  visit(root)
  return state
}

/** The first file of the commit that is gone here, or has another mode. */
const unlikeCommit = (root: string): string | undefined => {
  let raw: string
  try { raw = git(root, ["diff", "--raw", "--no-renames", "--no-ext-diff", "HEAD"]) } catch { return undefined }
  // `:100644 000000 <hash> <hash> D\t<path>`: gone is mode 0.
  return raw.split("\n").map(line => /^:(\d+) (\d+) \S+ \S+ \S+\t(.+)$/.exec(line)).find(found => found && found[1] !== found[2])?.[3]
}

/**
 * Vite+ lists the files a run wrote, not what it deleted, the empty folders it made or a mode it changed:
 * such a run looks as if it wrote nothing. Call it before the run, and what it returns after: that names
 * the first such path, so its pass is never skipped. A second run in the same files finds its work done, so
 * the commit counts too.
 */
export const watchUnlisted = (cwd: string): (() => string | undefined) => {
  const before = checkoutState(cwd)
  return () => {
    const after = checkoutState(cwd), root = cacheRoot(cwd)
    const holds = new Set([...after.keys()].map(path => resolve(path, "..")))
    const found = [...before].find(([path, mode]) => after.get(path) !== mode)?.[0]
      ?? [...after].find(([path, mode]) => !before.has(path) && (mode & 0o170000) === 0o040000 && !holds.has(path))?.[0]
    return found ? relative(root, found) : unlikeCommit(root)
  }
}

/**
 * Ask Vite+ what the run it just cached read. Undefined when any step is not cached, or read a
 * variable that is set (its cache key includes it) or a file Git doesn't track that no install and no step of it made.
 * Installed files count by content, like any other, with the lockfile and the package manager: an install
 * script may generate them from the project's own files.
 */
export const traceRun = (cwd: string, task: string): InputEvidence | undefined => {
  // The project's own vp first, as the run itself did: a global one may not start here (a new HOME makes it fetch its own Node).
  const body = execFileSync("sh", ["-c", 'PATH="$PWD/node_modules/.bin:$PATH" exec vp run --dry-run --json --cache -vv "$1"', "sh", task], {
    cwd,
    // The CLI's own environment holds secrets its commands never get, and Vite+ sends the remote cache a
    // plain hash of each variable a task declares. The run it just cached is in the local cache.
    env: { ...commandVariables(), VP_REMOTE_CACHE: "off" },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    maxBuffer: 16 * 1024 * 1024,
  })
  const plan = JSON.parse(body) as Plan
  // A trace that saw no project file proves nothing about the project.
  if (plan.version !== 1 || untracedHits(body).length > 0) return undefined
  const steps = leafSteps(plan.plan)
  if (steps.length === 0) return undefined
  // A dry run marks every step after one that writes files `unknown`, even when the
  // step reads none of them. Such a step still counts if its inputs miss those outputs.
  const written: string[] = []
  let writtenKnown = true
  for (const step of steps) {
    const baseline = step.cache?.baseline
    if (step.cache?.status === "unknown") {
      const reads = Object.entries(baseline?.fingerprint?.inputs ?? {})
      if (!writtenKnown || reads.length === 0) return undefined
      // A write inside a read directory only matters if it adds an entry the run did not list.
      const readsWritten = ([path, input]: (typeof reads)[number]) => written.some(output => {
        if (output === path) return true
        const below = path === "." ? output : output.startsWith(`${path}/`) ? output.slice(path.length + 1) : undefined
        if (below === undefined) return false
        if (input.type !== "dir") return true
        const [child] = below.split("/")
        return input.entries !== undefined && !input.entries.includes(child!)
      })
      if (reads.some(readsWritten)) return undefined
    } else if (step.cache?.status !== "hit") return undefined
    if (Array.isArray(baseline?.outputs)) written.push(...baseline.outputs)
    else writtenKnown = false
  }
  // What the run wrote: Vite+ leaves `outputs` out of a step that wrote nothing, and says
  // "notDownloaded" when it doesn't know.
  const writes = steps.every(step => step.cache?.baseline?.outputs === undefined || Array.isArray(step.cache.baseline.outputs))
    ? [...new Set(steps.flatMap(step => step.cache?.baseline?.outputs ?? []))].sort() : undefined
  const inputs: Record<string, PathEvidence> = {}
  const env: Record<string, null> = {}
  let dependencies = false
  // What Git tracks, under node_modules folders too, such as a fixture: no install brings that back.
  let known: ReadonlySet<string> | undefined
  const tracked = () => known ??= trackedFiles(plan.workspaceRoot)
  for (const step of steps) {
    const fingerprint = step.cache?.baseline?.fingerprint
    for (const [path, input] of Object.entries(fingerprint?.inputs ?? {})) {
      if (isInstalledDependency(path) && !tracked().has(path)) {
        dependencies = true
        if (notInstalledInput(path, file => writes?.includes(file) === true)) continue
      }
      const absolute = resolve(plan.workspaceRoot, path)
      if (input.type === "file") {
        // A rebuildable file the run deleted is fine to be missing next time.
        if (!existsSync(absolute)) {
          if (!input.mayBeMissing) return undefined
          inputs[path] = { type: "missing" }
        } else if (!isInstalledDependency(path) && !tracked().has(path) && !writes?.includes(path) && !madeHere(realpathSync(absolute))) return undefined
        else inputs[path] = { type: "file", sha256: digestFile(absolute), ...(input.mayBeMissing ? { mayBeMissing: true } : {}) }
      } else inputs[path] = input
    }
    for (const name of fingerprint?.env ?? []) {
      if (commandVariables()[name] !== undefined) return undefined
      env[name] = null
    }
  }
  // Without a lockfile, nothing stands for what was installed: no evidence.
  const lockfile = dependencies ? lockfileEvidence(plan.workspaceRoot) : undefined
  if (dependencies && !lockfile) return undefined
  // Vite+ reports a resolved root, as macOS /private/var for /var.
  const directory = relative(realpathSync(plan.workspaceRoot), realpathSync(cwd))
  for (const path of writes ?? []) try { made.set(realpathSync(resolve(plan.workspaceRoot, path)), digestFile(resolve(plan.workspaceRoot, path))) } catch { /* a folder, or gone */ }
  return { root: relative(realpathSync(cwd), realpathSync(plan.workspaceRoot)) || ".", ...(directory ? { directory } : {}),
    inputs, env, set: setVariables(commandVariables()), ...(lockfile ? { lockfile } : {}), ...(writes ? { writes } : {}) }
}

/** A local checkout as the matcher sees it. */
export const localEvidenceFileSystem = (root: string): EvidenceFileSystem => ({
  kind: path => {
    try {
      const stat = statSync(resolve(root, path))
      return stat.isFile() ? "file" : stat.isDirectory() ? "dir" : "other"
    } catch {
      return "missing"
    }
  },
  sha256: path => digestFile(resolve(root, path)),
  entries: path => readdirSync(resolve(root, path)),
  set: setVariables(commandVariables()),
  packageManager: () => packageManager(root),
})

/** Why the checkout no longer has every input as the passing run read it, if it does not. */
export const inputEvidenceMismatchAt = (cwd: string, evidence: InputEvidence): string | undefined => {
  const root = resolve(cwd, evidence.root)
  const directory = relative(root, resolve(cwd)) || "."
  if (directory !== (evidence.directory ?? "."))
    return `the check ran in ${evidence.directory ?? "the workspace root"}, not ${directory === "." ? "the workspace root" : directory}`
  return inputEvidenceMismatch(evidence, localEvidenceFileSystem(root))
}

/** Whether the workspace still has every input exactly as the passing run read it. */
export const matchesInputEvidence = (cwd: string, evidence: InputEvidence): boolean =>
  inputEvidenceMismatchAt(cwd, evidence) === undefined

const notesRef = (options: Pick<InputEvidenceCheckCacheOptions, "ref">) => `--ref=${options.ref ?? "effect-ci-inputs"}`

/** The signed records stored for one evidence key, newest first. */
export const readInputEvidenceRecords = (
  options: Pick<InputEvidenceCheckCacheOptions, "cwd" | "ref">, key: string,
): ReadonlyArray<SignedInputEvidence> => {
  try {
    return JSON.parse(git(options.cwd, ["notes", notesRef(options), "show", keyObject(options.cwd, key)]))
  } catch {
    return []
  }
}

/** Replace the records for one evidence key. Records go on stdin, never argv: a traced
 * `node_modules` makes each one hundreds of KB, past Linux's 128 KB per-argument limit
 * and, after a few records, macOS's 1 MB ARG_MAX. */
export const writeInputEvidenceRecords = (
  options: Pick<InputEvidenceCheckCacheOptions, "cwd" | "ref">, key: string, records: ReadonlyArray<SignedInputEvidence>,
): void => {
  // A notes commit needs a committer. CI runners often have none configured.
  const identity = (() => {
    try { git(options.cwd, ["var", "GIT_COMMITTER_IDENT"]); return [] }
    catch { return ["-c", "user.name=Effect CI", "-c", "user.email=effect-ci@localhost"] }
  })()
  git(options.cwd, [...identity, "notes", notesRef(options), "add", "--force", "--file", "-", keyObject(options.cwd, key)],
    JSON.stringify(records))
}

/**
 * Reuses a passing Vite+ check when every file it read is unchanged and no env var is set that
 * wasn't when it passed, on any commit. A trusted writer signs what Vite+ traced; a reader recomputes each digest.
 * Commands without a Vite+ trace always run.
 */
export const inputEvidenceCheckCache = (options: InputEvidenceCheckCacheOptions): CheckCache => {
  const watched = new Map<string, () => string | undefined>()
  return {
  lookup: (request) => Effect.sync(() => {
    if (!request.trace || request.workspace.kind !== "local") return false
    if (options.privateKey) watched.set(inputEvidenceKey(request), watchUnlisted(request.workspace.cwd))
    return readInputEvidenceRecords(options, inputEvidenceKey(request)).some(({ evidence, signature }) =>
      // A pass that wrote files runs again: Vite+ restores what it wrote from its cache.
      writesNothing(evidence) &&
      verify(null, Buffer.from(canonical(evidence)), options.publicKey, Buffer.from(signature, "base64url")) &&
      matchesInputEvidence(request.workspace.cwd, evidence))
  }),
  record: (request) => Effect.sync(() => {
    if (!request.trace || !options.privateKey ||
      request.workspace.kind !== "local") return
    const evidence = traceRun(request.workspace.cwd, request.trace.task)
    if (!evidence || (writesNothing(evidence) && watched.get(inputEvidenceKey(request))?.() !== undefined)) return
    const signature = Buffer.from(sign(null, Buffer.from(canonical(evidence)), options.privateKey)).toString("base64url")
    const key = inputEvidenceKey(request)
    writeInputEvidenceRecords(options, key, [
      { evidence, signature },
      ...readInputEvidenceRecords(options, key).filter(record => canonical(record.evidence) !== canonical(evidence)),
    ].slice(0, maximumRecords))
  }),
  }
}
