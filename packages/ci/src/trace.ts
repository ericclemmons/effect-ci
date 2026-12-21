/**
 * Caches a command by the files it touched, traced with fspy (packages/trace).
 *
 * A miss runs `effect-ci-trace <record.json> sh -c <command>`, which writes every path the
 * command read and wrote. A successful, completely traced run is stored: the digest of each
 * file it read (or that it was missing), the entries of each folder it listed, the files it
 * wrote (as blobs), the folders it made and its output. Its step replays from these records
 * (step-replay.ts); a command's own record also predicts what a new commit supersedes.
 */
import { execFileSync, spawnSync } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import {
  copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { isInstalledDependency, lockfiles } from "./input-evidence-match.ts"

/** What `effect-ci-trace` writes. */
export interface RawTrace {
  readonly exitCode: number
  /** Why the trace may be missing accesses, such as a nested trace. Never cache then. */
  readonly incomplete: string | null
  readonly reads: ReadonlyArray<string>
  readonly readDirs: ReadonlyArray<string>
  /** Files written and folders made. */
  readonly writes: ReadonlyArray<string>
}

/** A stored run. Paths are relative to the cache root. */
export interface TraceRecord {
  /** 2: `replaced` is recorded. A version 1 record may hide a file the command rewrote, so it never matches. */
  readonly version: 2
  readonly command: string
  /** File digest, or null when the command looked for it and it was missing. */
  readonly files: Readonly<Record<string, string | null>>
  /** Digest of the sorted entry names, or null when missing. */
  readonly dirs: Readonly<Record<string, string | null>>
  /** Written file → blob digest. */
  readonly outputs: Readonly<Record<string, string>>
  /** The outputs that were there before the command ran: it may have read or appended to them. */
  readonly replaced: ReadonlyArray<string>
  /** Folders the command made. A hit makes them again, empty ones too. */
  readonly folders?: ReadonlyArray<string>
}

const fileHashes = new Map<string, { readonly stamp: string; readonly digest: string }>()
/** A file's hash, remembered while its size and modification time stay the same. */
const binaryHash = (path: string): string | undefined => {
  try {
    const stat = statSync(path)
    const stamp = `${stat.size} ${stat.mtimeMs}`
    const known = fileHashes.get(path)
    if (known?.stamp === stamp) return known.digest
    const digest = sha256(readFileSync(path))
    fileHashes.set(path, { stamp, digest })
    return digest
  } catch {
    return undefined
  }
}

/**
 * The program a shell command starts: its first word after variable assignments, found on PATH
 * (or relative to `cwd`), as its real path and binary hash. Undefined for a builtin or a program
 * not found: the command alone keys it.
 */
export const programIdentity = (command: string, cwd: string, env: NodeJS.ProcessEnv): string | undefined => {
  const [name = ""] = command.trim().split(/\s+/).filter(word => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(word))
  const candidates = name.includes("/")
    ? [resolve(cwd, name)]
    : (env.PATH ?? "").split(":").filter(Boolean).map(directory => join(resolve(cwd, directory), name))
  for (const candidate of candidates) {
    try {
      // A folder or a missing file has no hash: try the next directory.
      const path = realpathSync(candidate)
      const digest = binaryHash(path)
      if (digest) return `${path}@${digest}`
    } catch {
      // Not here: try the next directory.
    }
  }
  return undefined
}

/**
 * Where a command found untraceable is remembered: the command and its directory, the program it
 * starts and the tracer. An upgrade of either is a new key, so the command is traced again. Keyed
 * variables and the platform key its step, not this: another platform runs other binaries anyway.
 */
export const untraceableKey = (root: string, cwd: string, command: string, env: NodeJS.ProcessEnv, tracer: string): string =>
  sha256(JSON.stringify({ command, cwd: relative(root, cwd), program: programIdentity(command, cwd, env), tracer: binaryHash(tracer) ?? tracer }))

/** Remembers that a command can't run traced, under its `untraceableKey`: the file is the record. */
export const rememberUntraceable = (root: string, key: string): void =>
  writeFileSync(join(ensureCacheDirectory(root), `${key}.json`), "")

/** Whether an earlier run found a command untraceable, under its `untraceableKey`. */
export const foundUntraceable = (root: string, key: string): boolean => existsSync(join(cacheDirectory(root), `${key}.json`))

/** Variables that change what a build produces. Every other variable still reaches the command. */
const keyedEnvironment = /^(CLOUDFLARE_|VITE_|NODE_ENV$)/

/** A Cloudflare credential: it keys a run by its name and CLOUDFLARE_ACCOUNT_ID, never its value. */
const credential = /^CLOUDFLARE_.*(TOKEN|SECRET|PASSWORD|KEY)$/

/** The variables that key a cached run, sorted. A credential counts by its name only. */
export const keyedVariables = (env: NodeJS.ProcessEnv) =>
  Object.entries(env).filter(([name]) => keyedEnvironment.test(name))
    .map(([name, value]) => credential.test(name) ? [name, "credential"] : [name, value]).sort()

/** Whether a credential in `env` names its account: none is set, or CLOUDFLARE_ACCOUNT_ID is. */
export const accountKnown = (env: NodeJS.ProcessEnv): boolean =>
  !!env.CLOUDFLARE_ACCOUNT_ID || !Object.keys(env).some(name => credential.test(name))

/** A tool's own cache inside node_modules, such as Vite's: not an install, an input or an output. */
const toolCache = (path: string) => /(^|\/)node_modules\/\.(cache|vite|vite-temp|vitest-cache)(\/|$)/.test(path)

/** Every folder above `path`, nearest first. */
const ancestors = function* (path: string) {
  for (let at = path.lastIndexOf("/"); at > 0; at = path.lastIndexOf("/", at - 1)) yield path.slice(0, at)
}

/**
 * Written paths that are a tool's cache, or only the folders that lead to one: `mkdir -p
 * node_modules/.vite`. On Linux, fspy reports every mkdir as a write, even of a folder that's
 * already there. Linear in the writes: a big build writes tens of thousands of paths.
 */
const notInstalls = (written: Iterable<string>) => {
  const list = [...written]
  // Folders holding a written tool cache.
  const leadToCache = new Set<string>()
  for (const path of list) if (toolCache(path)) for (const folder of ancestors(path)) leadToCache.add(folder)
  // Folders holding a written path that is neither a tool cache nor on the way to one.
  const holdOther = new Set<string>()
  for (const path of list) if (!toolCache(path) && !leadToCache.has(path)) for (const folder of ancestors(path)) holdOther.add(folder)
  return (path: string) => toolCache(path) || (leadToCache.has(path) && !holdOther.has(path))
}

const sha256 = (value: string | Buffer) => createHash("sha256").update(value).digest("hex")

/** The built `effect-ci-trace`, from EFFECT_CI_TRACE or this checkout's packages/trace. */
export const traceBinary = (): string | undefined => {
  const here = dirname(fileURLToPath(import.meta.url))
  const shipped = `trace/${process.platform}-${process.arch}/effect-ci-trace`
  const candidates = [
    process.env.EFFECT_CI_TRACE,
    // The npm package: dist/*.js or dist/chunks/*.js, with trace/ beside dist/.
    resolve(here, "..", shipped),
    resolve(here, "../..", shipped),
    // This repo: the committed prebuilt binaries, else a local cargo build.
    resolve(here, "../../effect-ci", shipped),
    resolve(here, "../../trace/target/release/effect-ci-trace"),
  ]
  return candidates.find((path): path is string => !!path && existsSync(path))
}

/** What `-v` prints when a command runs uncached because a trace is already active. */
export const nestedTraceNote = "cache skipped: already inside a traced command"

/** What fspy prints, and `effect-ci-trace` exits 127 with, when it starts inside another fspy session. */
export const alreadyTraced = /already tracked by an outer fspy session/

/**
 * What Vite+ 1.9 and earlier print when a cached `vp` task starts inside another fspy session
 * (fixed by voidzero-dev/vite-task#1045, not yet released).
 */
export const vitePlusNestedSpawn = /Failed to spawn process: underlying os error: Invalid argument/

/**
 * Whether the environment says this process runs under a trace: `effect-ci-trace` sets
 * EFFECT_CI_TRACED, and fspy sets FSPY for everything it traces (Vite+'s cached tasks too).
 */
export const tracedEnvironment = (env: NodeJS.ProcessEnv = process.env): boolean =>
  !!env.EFFECT_CI_TRACED || env.FSPY === "1"

const probed = new Map<string, boolean>()

/**
 * Whether this process already runs inside an fspy trace, so a second one can't start. The
 * environment says so, unless a command cleared it: on Linux, fspy's seccomp filter outlives a
 * cleared environment, so ask the tracer itself once (it refuses an outer session).
 */
export const insideTrace = (tracer: string | undefined, env: NodeJS.ProcessEnv = process.env): boolean => {
  if (tracedEnvironment(env)) return true
  if (!tracer) return false
  const known = probed.get(tracer)
  if (known !== undefined) return known
  const directory = mkdtempSync(join(tmpdir(), "effect-ci-trace-probe-"))
  try {
    const probe = spawnSync(tracer, [join(directory, "probe.json"), "true"], {
      encoding: "utf8", stdio: ["ignore", "ignore", "pipe"], timeout: 30_000,
    })
    const nested = probe.status === 127 && alreadyTraced.test(probe.stderr ?? "")
    probed.set(tracer, nested)
    return nested
  } finally {
    rmSync(directory, { force: true, recursive: true })
  }
}

/**
 * The checkout a command's reads are cached against: the Git root, else the folder effect-ci runs
 * in when the command runs inside it, else the command's own folder. Resolved through symlinks,
 * because traced paths are (macOS's /var is /private/var).
 */
export const cacheRoot = (cwd: string, launched: string = process.cwd()): string => {
  const real = (path: string) => { try { return realpathSync(path) } catch { return resolve(path) } }
  try {
    return real(execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim())
  } catch {
    const [directory, start] = [real(cwd), real(launched)]
    const fromStart = relative(start, directory)
    return fromStart.startsWith("..") || isAbsolute(fromStart) ? directory : start
  }
}

/**
 * Effect CI's own per-run records (traces, steps, approvals) live under `.effect-ci/cache/node_modules`.
 * Tools that scan a project (Vitest, oxlint, tsc, Vite+'s tracing) skip any `node_modules`, so a new
 * record is never a new input of a cached task. `.effect-ci/cache` itself is created whole before a run
 * and never changes its listing, so it is no input change either.
 */
export const recordsDirectory = (root: string) => join(root, ".effect-ci", "cache", "node_modules")

export const cacheDirectory = (root: string) => join(recordsDirectory(root), "trace")

/** Effect CI's state folder, whole, before a run: its listing never changes while commands run. */
export const ensureStateDirectory = (root: string): void => {
  mkdirSync(recordsDirectory(root), { recursive: true })
  const ignore = join(root, ".effect-ci", "cache", ".gitignore")
  if (!existsSync(ignore)) writeFileSync(ignore, "*\n")
}

/**
 * Creates a folder of the records: command traces by default, or step records or approvals. The
 * cache ignores itself, so a cached run never leaves the checkout dirty.
 */
export const ensureCacheDirectory = (root: string, folder: "trace" | "steps" | "approvals" = "trace"): string => {
  ensureStateDirectory(root)
  const directory = join(recordsDirectory(root), folder)
  mkdirSync(directory, { recursive: true })
  return directory
}

/** A command's own key, for its last record: its text, directory and platform. */
export const traceKey = (root: string, cwd: string, command: string): string =>
  sha256(JSON.stringify({ command, cwd: relative(root, cwd), platform: `${process.platform}-${process.arch}` }))

/** A path the cache can see: inside the root, outside its own and Git's state. */
const inside = (root: string, path: string): string | undefined => {
  const relativePath = relative(root, isAbsolute(path) ? resolve(path) : resolve(root, path))
  if (relativePath === "" || relativePath.startsWith("..") || isAbsolute(relativePath)) return undefined
  const [top, next] = relativePath.split("/")
  if (top === ".git" || (top === ".effect-ci" && next === "cache")) return undefined
  return relativePath
}

const fileDigest = (path: string): string | null => {
  try {
    return statSync(path).isFile() ? sha256(readFileSync(path)) : `dir`
  } catch {
    return null
  }
}

const dirDigest = (path: string): string | null => {
  try {
    return sha256(readdirSync(path).sort().join("\0"))
  } catch {
    return null
  }
}

/** Whether a path is written, or a folder holding a written path. */
const coverage = (written: Iterable<string>) => {
  const covered = new Set<string>()
  for (const path of written) {
    covered.add(path)
    for (const folder of ancestors(path)) covered.add(folder)
  }
  return (path: string) => covered.has(path)
}

/**
 * The checkout paths a traced run read (files) and listed (folders), relative to `root`. What it
 * wrote or made is an output, not an input, even when it read it back or checked its folder: a
 * fresh checkout doesn't have it. Installed
 * dependencies stand in as their lockfiles, from `cwd` up to `root`: the same lockfile installs
 * the same files. Paths only: a runner that can't read the checkout (a Cloudflare Container)
 * uses these as they are.
 */
export const tracedInputs = (root: string, cwd: string, trace: Pick<RawTrace, "reads" | "readDirs" | "writes">) => {
  const written = new Set(trace.writes.map(path => inside(root, path)).filter(path => path !== undefined))
  // A tool's cache is written, so its folders are no input, but it is no output either.
  const cache = notInstalls(written)
  const writes = new Set([...written].filter(path => !cache(path)))
  const covers = coverage(written)
  let installed = false
  // A path inside a folder the command made didn't exist before it ran: the command wrote it, even
  // when the tracer saw only a read (macOS `cp` copies with a call fspy doesn't see as a write).
  const made = (path: string) => {
    for (const folder of ancestors(path)) if (writes.has(folder)) return true
    return false
  }
  const input = (path: string): string | undefined => {
    const relativePath = inside(root, path)
    if (relativePath === undefined || toolCache(relativePath) || covers(relativePath) || made(relativePath)) return undefined
    if (!isInstalledDependency(relativePath)) return relativePath
    installed = true
    return undefined
  }
  const files = new Set(trace.reads.map(input).filter(path => path !== undefined))
  const dirs = new Set(trace.readDirs.map(input).filter(path => path !== undefined))
  const lockfilePaths: Array<string> = []
  if (installed) for (let directory = cwd; ; directory = dirname(directory)) {
    for (const lockfile of Object.keys(lockfiles)) {
      const relativePath = inside(root, join(directory, lockfile))
      if (relativePath !== undefined) lockfilePaths.push(relativePath)
    }
    if (relative(root, directory) === "" || dirname(directory) === directory) break
  }
  return { files: [...files], dirs: [...dirs], lockfiles: lockfilePaths, writes }
}

/** What was in the checkout just before a command ran (see `beforeRun`). */
export interface Before {
  /** Every file, relative to the root. Installed dependencies, Git's and Effect CI's own state are left out. */
  readonly files: ReadonlySet<string>
  /** The file system's time then, in ms. */
  readonly at: number
}

/**
 * Looks at the checkout just before a command runs. A trace says which files the command wrote, not
 * whether they were there first, and a file that was is an input: the command may have read it,
 * appended to it or replaced it.
 */
export const beforeRun = (root: string): Before => {
  const files = new Set<string>()
  const visit = (folder: string) => {
    let entries
    try { entries = readdirSync(join(root, folder), { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      if (entry.name === "node_modules" || entry.name === ".git") continue
      const path = folder ? `${folder}/${entry.name}` : entry.name
      if (path === ".effect-ci/cache") continue
      if (entry.isDirectory()) visit(path)
      else files.add(path)
    }
  }
  visit("")
  const clock = join(ensureCacheDirectory(root), `clock-${randomUUID()}`)
  writeFileSync(clock, "")
  const at = statSync(clock).ctimeMs
  rmSync(clock)
  return { files, at }
}

/**
 * The first input that changed while the command ran, or undefined. The command may have read it
 * before the change, so the run never stands for the checkout it left.
 */
export const changedWhileRunning = (root: string, record: Pick<TraceRecord, "files">, before: Before): string | undefined => Object.keys(record.files).find(path => {
  try {
    const stat = statSync(join(root, path))
    return !stat.isDirectory() && stat.ctimeMs > before.at
  } catch {
    return before.files.has(path)
  }
})

/** Why a finished run can't be cached, or undefined when it can. */
export const uncacheable = (root: string, trace: RawTrace): string | undefined => {
  // A failed command never gets here: the tracer exits with its status, so the run fails first.
  if (trace.incomplete) return trace.incomplete
  // A package manager owns installed dependencies, and keeps an up-to-date install fast.
  const written = trace.writes.map(path => inside(root, path) ?? "")
  const cache = notInstalls(written)
  if (written.some(path => isInstalledDependency(path) && !cache(path))) return "it installs dependencies"
  return undefined
}

/**
 * The record for a finished run, or undefined when it can't be cached: see `uncacheable`, or it
 * read nothing in the checkout (so there is nothing to invalidate it).
 */
export const recordRun = (root: string, cwd: string, command: string, trace: RawTrace, before: Before): TraceRecord | undefined => {
  if (uncacheable(root, trace)) return undefined
  const inputs = tracedInputs(root, cwd, trace)
  const writes = inputs.writes
  const files: Record<string, string | null> = {}
  const dirs: Record<string, string | null> = {}
  for (const path of inputs.files) files[path] = fileDigest(join(root, path))
  for (const path of inputs.dirs) dirs[path] = dirDigest(join(root, path))
  for (const path of inputs.lockfiles) if (existsSync(join(root, path))) files[path] = fileDigest(join(root, path))
  const outputs: Record<string, string> = {}
  const folders: Array<string> = []
  const blobs = join(ensureCacheDirectory(root), "blobs")
  // Everything inside a folder the command made is its output: tools such as tar, ditto, rsync and
  // `cp -c` write files the macOS tracer doesn't see.
  const made = (path: string): Array<string> => readdirSync(join(root, path), { withFileTypes: true })
    .flatMap(entry => {
      const child = `${path}/${entry.name}`
      return toolCache(child) ? [] : entry.isDirectory() ? [child, ...made(child)] : [child]
    })
  for (const path of [...writes]) if (existsSync(join(root, path)) && lstatSync(join(root, path)).isDirectory()) for (const child of made(path)) writes.add(child)
  for (const path of writes) {
    const absolute = join(root, path)
    if (!existsSync(absolute)) continue
    if (lstatSync(absolute).isDirectory()) folders.push(path)
    if (!lstatSync(absolute).isFile()) continue
    const digest = sha256(readFileSync(absolute))
    mkdirSync(blobs, { recursive: true })
    if (!existsSync(join(blobs, digest))) copyFileSync(absolute, join(blobs, digest))
    outputs[path] = digest
  }
  // A path through a linked folder is listed under the real one.
  const wasThere = (path: string) => {
    if (before.files.has(path)) return true
    try { return before.files.has(relative(root, join(realpathSync(dirname(join(root, path))), basename(path)))) } catch { return true }
  }
  const replaced = Object.keys(outputs).filter(wasThere)
  if (Object.keys(files).length === 0 && Object.keys(dirs).length === 0 && replaced.length === 0) return undefined
  return { version: 2, command, files, dirs, outputs, folders, replaced }
}

/**
 * The first input that changed since `record` ran, or undefined when every input matches. A file the
 * run wrote is one too: it must hold what the run left there, or be missing as it was before the run.
 * Anything else is someone's change, which a replay would overwrite.
 */
export const changedInput = (root: string, record: Pick<TraceRecord, "files" | "dirs" | "outputs" | "replaced">): string | undefined => {
  const replaced = new Set(record.replaced)
  for (const [path, digest] of Object.entries(record.outputs)) {
    // An earlier command of the step read it before this write: its first state is checked below.
    if (path in record.files) continue
    const now = fileDigest(join(root, path))
    if (now !== digest && (now !== null || replaced.has(path))) return path
  }
  for (const [path, digest] of Object.entries(record.files))
    if (fileDigest(join(root, path)) !== digest) return path
  for (const [path, digest] of Object.entries(record.dirs))
    if (dirDigest(join(root, path)) !== digest) return `${path}/`
  return undefined
}

/** Writes the stored outputs back into the checkout. */
export const restoreOutputs = (root: string, record: Pick<TraceRecord, "outputs" | "folders">): void => {
  for (const path of record.folders ?? []) mkdirSync(join(root, path), { recursive: true })
  const blobs = join(cacheDirectory(root), "blobs")
  for (const [path, digest] of Object.entries(record.outputs)) {
    const target = join(root, path)
    mkdirSync(dirname(target), { recursive: true })
    rmSync(target, { force: true, recursive: true })
    copyFileSync(join(blobs, digest), target)
  }
}

export const readRecord = (root: string, key: string): TraceRecord | undefined => {
  try {
    const record = JSON.parse(readFileSync(join(cacheDirectory(root), `${key}.json`), "utf8")) as TraceRecord
    return record.version === 2 ? record : undefined
  } catch {
    return undefined
  }
}

/** Drops a stored run, so the next run misses. */
export const removeRecord = (root: string, key: string): void =>
  rmSync(join(cacheDirectory(root), `${key}.json`), { force: true })

export const writeRecord = (root: string, key: string, record: TraceRecord): void => {
  const path = join(ensureCacheDirectory(root), `${key}.json`)
  writeFileSync(`${path}.tmp`, JSON.stringify(record))
  renameSync(`${path}.tmp`, path)
}
