/**
 * Caches a command by the files it touched, traced with fspy (packages/trace).
 *
 * A miss runs `effect-ci-trace <record.json> sh -c <command>`, which writes every path the
 * command read and wrote. A successful, completely traced run is stored: the digest of each
 * file it read (or that it was missing), the entries of each folder it listed, the files it
 * wrote (as blobs), the folders it made and its output. Its step replays from these records
 * (step-replay.ts); a command's own record also predicts what a new commit supersedes.
 */
import { givenVariable } from "./step-environment.ts"
import { execFileSync, spawnSync } from "node:child_process"
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto"
import {
  copyFileSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, writeFileSync, type Stats,
} from "node:fs"
import { homedir, release, tmpdir } from "node:os"
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { isInstalledDependency, lockfiles, notInstalledFile, notInstalledInput, toolCache } from "./input-evidence-match.ts"
import type { GitAnswers } from "./git-inputs.ts"
import { linkFollower } from "./links.ts"
import { wholeCheckout, type TracedPaths } from "./supersede.ts"

export { linkFollower, wholeCheckout }

/** What `effect-ci-trace` writes. */
export interface RawTrace {
  readonly exitCode: number
  /** Why the trace may be missing accesses, such as a nested trace. Never cache then. */
  readonly incomplete: string | null
  readonly reads: ReadonlyArray<string>
  readonly readDirs: ReadonlyArray<string>
  /** Files written and folders made. */
  readonly writes: ReadonlyArray<string>
  /** Those of `writes` in node_modules that are outputs, not an install. Only Vite+'s record of a run says so. */
  readonly generated?: ReadonlyArray<string>
  /** Those of `writes` it only ever made as folders, never wrote, linked or moved something to. */
  readonly folders?: ReadonlyArray<string>
  /** Each link it made, or moved, with the text in it: where the link led. */
  readonly links?: ReadonlyArray<readonly [string, string]>
  /** Each folder it moved, from and to. */
  readonly moves?: ReadonlyArray<readonly [string, string]>
  /** Apart from `reads` and `readDirs`, when the host asked for that: what each Git command read in a `.git` folder,
   * with the names of the variables that steered it. `followTrace` puts it back, or in `answers`. */
  readonly git?: ReadonlyArray<{ readonly asked: ReadonlyArray<string>; readonly variables: ReadonlyArray<string>; readonly path: string; readonly listed: boolean }>
  /** What it asked Git that names no commit by itself, and Git's answers. */
  readonly answers?: GitAnswers
  /** Docker ran a container meanwhile, or may have: no tracer sees what its daemon and containers read. Only a host asks (docker-ran.ts). */
  readonly docker?: true
  /** Its paths are the real ones, and each link on the way is a read (`linkFollower`). A tracer writes them as the program named them. */
  readonly followed?: boolean
}

/** A name nobody can compare: with a letter that wasn't UTF-8, or in quotes, as older tracers wrote one such as `it's`. */
export const unreadableName = (path: string): boolean => path.includes("\uFFFD") || /(^|\/)"/.test(path)
/** What a tracer wrote. All it leaves unsaid, or says in a way nobody can read, makes it incomplete: it never counts as nothing read. */
export const rawTrace = (text: string): RawTrace => {
  const unknown = (incomplete: string): RawTrace => ({ exitCode: 1, incomplete, reads: [], readDirs: [], writes: [] })
  try {
    const trace = JSON.parse(text) as RawTrace
    // Such as what a host leaves in the place of a trace.
    if (trace.incomplete && !trace.reads) return unknown(trace.incomplete)
    const names = [trace.reads, trace.readDirs, trace.writes, trace.folders ?? [], ...trace.links ?? [], ...trace.moves ?? [], (trace.git ?? []).map(({ path }) => path)].flat()
    if (!names.every(path => typeof path === "string") || typeof trace.exitCode !== "number" && !trace.incomplete) return unknown("what it read can't be read back")
    const odd = names.find(unreadableName)
    return odd === undefined ? trace : { ...trace, incomplete: `it used ${odd}, a name that can't be read back` }
  } catch { return unknown("what it read can't be read back") }
}

/** A stored run. Paths are relative to the cache root. */
export interface TraceRecord {
  /** 10: every name is as the program wrote it, an apostrophe or an accent too. 8: what it read through a link it made is recorded, wherever that led, and as in 7: Git data, files outside the checkout, installed files and every listed folder are recorded,
   * it removed no tracked file, and its command saw CI=true. Older records may
   * hide an input, so they never match. */
  readonly version: 10
  readonly command: string
  /** File digest, or null when the command looked for it and it was missing. A file outside the
   * checkout is under its absolute path; Git's own data is under `.git/` (see `gitPaths`). */
  readonly files: Readonly<Record<string, string | null>>
  /** The sorted entry names, or null when missing. `""` is the root. */
  readonly dirs: Readonly<Record<string, ReadonlyArray<string> | null>>
  /** Written file → blob digest. */
  readonly outputs: Readonly<Record<string, string>>
  /** The outputs that were there before the command ran. One that Git tracks, or the command also
   * read, is in `files` too, as the command found it: what it left there never stands for that. */
  readonly replaced: ReadonlyArray<string>
  /** Folders the command made. A hit makes them again, empty ones too. */
  readonly folders?: ReadonlyArray<string>
  /** What `npm ci` left in `node_modules`: never copied, so it counts only while it is still there, untouched. */
  readonly installed?: Installed
  /** The variables a Vite+ task declares, by keyed hash; null when unset. Only Vite+'s own record of a run has it, only where `bestEffort`. */
  readonly env?: Readonly<Record<string, string | null>>
}

/** Each `node_modules` folder an `npm ci` made. `by`: the Node, npm and npm settings it ran with. */
export interface Installed {
  readonly by: string
  readonly folders: Readonly<Record<string, { readonly digest: string; /** Its own dot entries, such as `.package-lock.json`. */ readonly dots: ReadonlyArray<string> }>>
}

interface FileHash { readonly size: number; readonly mtimeMs: number; readonly ctimeMs: number; readonly ino: number; readonly digest: string }
const fileHashes = new Map<string, FileHash>()
/** The hash of a file outside the checkout (a program, a runtime's binary), read again only when `same` says it may have changed. */
const fileHash = (path: string, stat: Stats, same: (known: FileHash) => boolean): string => {
  const known = fileHashes.get(path)
  if (known && known.size === stat.size && known.mtimeMs === stat.mtimeMs && same(known)) return known.digest
  const digest = sha256(readFileSync(path))
  fileHashes.set(path, { size: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, ino: stat.ino, digest })
  return digest
}
/** A program's hash, remembered while its size and modification time stay the same. */
const binaryHash = (path: string): string | undefined => {
  try { return fileHash(path, statSync(path), () => true) } catch { return undefined }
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

/** Keyed variables whose values are no secret. */
const publicVariable = /^(NODE_ENV|CLOUDFLARE_ACCOUNT_ID)$/

/**
 * This machine's own key, outside every checkout, so it never travels with `.effect-ci/cache`.
 * Records name what they hold by hash, and a CI cache carries them off the machine: a plain hash of
 * a short value could be guessed. Records from another machine that depend on one never match.
 */
export const machineKeyPath = () => join(homedir(), ".config", "effect-ci", "record-key")
let machineKey: Buffer | undefined
export const keyed = (value: string | Buffer): string => {
  if (!machineKey) {
    const path = machineKeyPath()
    try {
      mkdirSync(dirname(path), { recursive: true })
      // Written whole under its own name, then linked: a run at the same time never reads half a key.
      const own = `${path}.${randomUUID()}`
      if (!existsSync(path)) {
        writeFileSync(own, randomBytes(32), { mode: 0o600 })
        try { linkSync(own, path) } catch { /* another run made it first */ } finally { rmSync(own, { force: true }) }
      }
      machineKey = readFileSync(path)
      if (machineKey.length !== 32) machineKey = undefined
    } catch { /* no home to keep it in */ }
    // Known to this process only: what it records never matches later.
    machineKey ??= randomBytes(32)
  }
  return createHmac("sha256", machineKey).update(value).digest("hex")
}

/** One variable of this process, never in plain text. */
export const variableDigest = (name: string): string | null => process.env[name] === undefined ? null : keyed(process.env[name])

/** The variables that key a cached run, sorted. A credential counts by its name only, and any other
 * value that could be secret by this machine's keyed hash. */
export const keyedVariables = (env: NodeJS.ProcessEnv) =>
  Object.entries(env).filter(([name]) => keyedEnvironment.test(name))
    .map(([name, value]) => [name, credential.test(name) ? "credential" : publicVariable.test(name) ? value : keyed(value ?? "")]).sort()

/** A file that holds variables, such as `.env.local`. */
export const variablesFile = (path: string): boolean => /^\.(env|dev\.vars)(\.|$)|^\.npmrc$/.test(basename(path))

/** Whether a credential in `env` names its account: none is set, or CLOUDFLARE_ACCOUNT_ID is. */
export const accountKnown = (env: NodeJS.ProcessEnv): boolean =>
  !!env.CLOUDFLARE_ACCOUNT_ID || !Object.keys(env).some(name => credential.test(name))

/** The outermost `node_modules` folder an installed path is in. */
export const packagesFolder = (path: string): string => {
  const parts = path.split("/")
  return parts.slice(0, parts.indexOf("node_modules") + 1).join("/")
}

/** The one install that starts over every time, so it's worth skipping: every other manager sees by itself that nothing changed. */
const startsOver = /^\s*npm (ci|clean-install)( --[\w.:/@=-]+)*\s*$/

const installedBy = (root: string, env: NodeJS.ProcessEnv = process.env): string => sha256(JSON.stringify([...["node", "npm"].map(name => programIdentity(name, root, env)),
  Object.entries(env).filter(([name]) => /^npm_config_/i.test(name)).map(([name, value]) => [name, keyed(value ?? "")]).sort()]))

/**
 * An installed folder by each entry's name, size, mode, inode and times: any write changes one of them. A dot entry that
 * the install didn't leave at its top is a tool's, not a package (npm allows no such name), so it doesn't count.
 */
const installedFolder = (root: string, folder: string, dots?: ReadonlyArray<string>): Installed["folders"][string] | undefined => {
  const hash = createHash("sha256"), kept: Array<string> = []
  const visit = (path: string, top: boolean) => {
    for (const entry of readdirSync(join(root, path), { withFileTypes: true }).sort((a, b) => a.name < b.name ? -1 : 1)) {
      const child = `${path}/${entry.name}`
      if (toolCache(child)) continue
      if (top && entry.name.startsWith(".")) {
        if (dots && entry.name !== ".bin" && !dots.includes(entry.name)) continue
        kept.push(entry.name)
      }
      const { ino, size, mode, mtimeMs, ctimeMs } = lstatSync(join(root, child))
      hash.update(JSON.stringify(entry.isDirectory() ? [child, mode] : [child, mode, ino, size, mtimeMs, ctimeMs]))
      if (entry.isDirectory()) visit(child, false)
    }
  }
  try { visit(folder, true) } catch { return undefined }
  return { digest: hash.digest("hex"), dots: kept }
}

/** The first installed folder that isn't as `npm ci` left it, or what else it ran with. */
export const changedInstall = (root: string, installed: Installed): string | undefined =>
  installed.by !== installedBy(root) ? "Node, npm or its settings"
    : Object.entries(installed.folders).find(([folder, { digest, dots }]) => installedFolder(root, folder, dots)?.digest !== digest)?.[0]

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
    givenVariable("EFFECT_CI_TRACE"),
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

type Probe = "starts" | "nested" | "cannot start"
const probed = new Map<string, Probe>()

/** Starts the tracer once around a command that does nothing. */
const probe = (tracer: string): Probe => {
  const known = probed.get(tracer)
  if (known) return known
  const directory = mkdtempSync(join(tmpdir(), "effect-ci-trace-probe-"))
  try {
    const { status, stderr, error } = spawnSync(tracer, [join(directory, "probe.json"), "true"], {
      encoding: "utf8", stdio: ["ignore", "ignore", "pipe"], timeout: 30_000,
    })
    const result = status === 127 && alreadyTraced.test(stderr ?? "") ? "nested"
      // Too slow to answer on a busy machine: it did start.
      : status === 0 || (error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT" ? "starts" : "cannot start"
    probed.set(tracer, result)
    return result
  } finally {
    rmSync(directory, { force: true, recursive: true })
  }
}

/**
 * Whether this process already runs inside an fspy trace, so a second one can't start. The
 * environment says so, unless a command cleared it: on Linux, fspy's seccomp filter outlives a
 * cleared environment, so ask the tracer itself once (it refuses an outer session).
 */
export const insideTrace = (tracer: string | undefined, env: NodeJS.ProcessEnv = process.env): boolean => {
  if (tracedEnvironment(env)) return true
  return tracer !== undefined && probe(tracer) === "nested"
}

/** Whether the tracer can't start here, such as on an older glibc or on musl: its commands would never run. */
export const cannotStart = (tracer: string | undefined): boolean => tracer !== undefined && probe(tracer) === "cannot start"

/**
 * The checkout a command's reads are cached against: the Git root, else the folder effect-ci runs
 * in when the command runs inside it, else the command's own folder. Resolved through symlinks,
 * because traced paths are (macOS's /var is /private/var).
 */
export const cacheRoot = (cwd: string, launched: string = process.cwd()): string => {
  const real = (path: string) => { try { return realpathSync(path) } catch { return resolve(path) } }
  const directory = real(cwd)
  // Found without starting Git: a host traces this process too, and Git reading HEAD would make
  // every check depend on the commit.
  for (let at = directory; ; at = dirname(at)) {
    if (existsSync(join(at, ".git"))) return at
    if (dirname(at) === at) break
  }
  const start = real(launched)
  const fromStart = relative(start, directory)
  return fromStart.startsWith("..") || isAbsolute(fromStart) ? directory : start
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
  // It may make ~/.config: a command that lists the home folder (Bun lists every folder above the project) would
  // see it appear between its first two runs. A host traces this process, and no check may depend on its Container's key.
  if (!tracedEnvironment()) keyed("")
}

/**
 * Creates a folder of the records: command traces by default, or step records or approvals. The
 * cache ignores itself, so a cached run never leaves the checkout dirty.
 */
export const ensureCacheDirectory = (root: string, folder: "trace" | "steps" | "approvals" | "runs" = "trace"): string => {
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
  const absolute = isAbsolute(path) ? resolve(path) : resolve(root, path)
  // Most paths, and a big trace has tens of thousands.
  const relativePath = absolute.startsWith(`${root}/`) ? absolute.slice(root.length + 1) : relative(root, absolute)
  if (relativePath === "" || relativePath.startsWith("..") || isAbsolute(relativePath)) return undefined
  const [top, next] = relativePath.split("/")
  if (top === ".git" || (top === ".effect-ci" && next === "cache")) return undefined
  return relativePath
}

/**
 * Git's own data a command read, named from the checkout: `.git/HEAD`, `.git/refs/heads/main`. In a
 * linked worktree the shared folder is `.git/common/`. Objects are named by their content, so what
 * points at them (HEAD, refs, the index, `shallow`) is what counts.
 */
const gitPaths = (root: string) => {
  const dot = join(root, ".git")
  let own = dot, common = dot
  try {
    if (statSync(dot).isFile()) own = resolve(root, readFileSync(dot, "utf8").replace(/^gitdir:\s*/, "").trim())
    common = existsSync(join(own, "commondir")) ? resolve(own, readFileSync(join(own, "commondir"), "utf8").trim()) : own
  } catch { /* Not a Git checkout. */ }
  const below = (folder: string, path: string) => {
    const inner = relative(folder, path)
    return inner.startsWith("..") || isAbsolute(inner) ? undefined : inner
  }
  return {
    /** `.git/…` for a path in Git's folders, "" for one that says nothing by itself, undefined for any other. */
    name: (path: string): string | undefined => {
      const mine = below(own, path)
      const inner = mine ?? below(common, path)
      if (inner === undefined) return path === dot ? "" : undefined
      if (inner === "" || inner === "refs" || inner === "objects" || inner.startsWith("objects/")) return ""
      return mine !== undefined ? `.git/${inner}` : `.git/common/${inner}`
    },
    path: (name: string) => name.startsWith(".git/common/") ? join(common, name.slice(12)) : join(own, name.slice(5)),
  }
}

/** The staged tree. The index file also holds each checkout's own file times, which say nothing. */
const stagedTree = (root: string): Buffer | null => {
  try {
    return execFileSync("git", ["ls-files", "-s", "-v", "-z"], { cwd: root, stdio: ["ignore", "pipe", "ignore"], maxBuffer: 1024 * 1024 * 1024 })
  } catch {
    return null
  }
}
const indexDigest = (root: string): string | null => {
  const staged = stagedTree(root)
  return staged && sha256(staged)
}
/** The paths of `stagedTree`: each entry is its flags, a tab, then the path. */
const stagedPaths = (staged: Buffer): ReadonlyArray<string> =>
  new TextDecoder().decode(staged).split("\0").filter(Boolean).map(entry => entry.slice(entry.indexOf("\t") + 1))

/** A file's content and whether it can be executed. */
const contentDigest = (path: string, mode: number) => (variablesFile(path) ? keyed : sha256)(readFileSync(path)) + (mode & 0o100 ? "x" : "")

const isIndex = (path: string) => path === ".git/index"

/** A path as a record names it: from the root, or absolute outside the checkout. */
const recordPath = (root: string, path: string) => path.startsWith(".git/") ? gitPaths(root).path(path) : isAbsolute(path) ? path : join(root, path)

/**
 * Where Vite+'s `node` keeps the version it picked for every folder on this machine. It rewrites the
 * file whenever `node` runs in a new folder, so a record holds only the versions of its own checkout.
 */
const isVitePlusNodes = (path: string): boolean => {
  if (!path.endsWith("/cache/resolve_cache.json")) return false
  const home = process.env.VP_HOME || join(homedir(), ".vite-plus")
  const real = (at: string) => { try { return realpathSync(at) } catch { return resolve(at) } }
  return real(dirname(dirname(path))) === real(home)
}
const vitePlusNodes = (root: string, path: string): string | undefined => {
  try {
    const entries = Object.entries<{ version: string }>(JSON.parse(readFileSync(path, "utf8")).entries)
    const own = [root, realpathSync(root)]
    return [...new Set(entries.filter(([folder]) => own.some(at => `${folder}/`.startsWith(`${at}/`))).map(([, { version }]) => version))].sort().join(" ")
  } catch { return undefined }
}

export const fileDigest = (root: string, path: string): string | null => {
  if (isIndex(path)) return indexDigest(root)
  if (path === wholeCheckout) return checkoutDigest(root)
  const at = recordPath(root, path)
  try {
    const stat = statSync(at)
    if (!stat.isFile()) return "dir"
    if (!isAbsolute(path)) return contentDigest(at, stat.mode)
    const nodes = isVitePlusNodes(at) ? vitePlusNodes(root, at) : undefined
    if (nodes !== undefined) return `node ${nodes}`
    // One that may hold secrets gets this machine's keyed hash, never a plain one.
    if (variablesFile(at)) return contentDigest(at, stat.mode)
    return fileHash(at, stat, known => known.ino === stat.ino && known.ctimeMs === stat.ctimeMs) + (stat.mode & 0o100 ? "x" : "")
  } catch (error) {
    // There, but not readable by this user: it never matches.
    return (error as NodeJS.ErrnoException).code === "EACCES" ? `unreadable ${randomUUID()}` : null
  }
}

/** Entries of the root that are Git's, Effect CI's or the package manager's, not the project's. */
const ownEntries = new Set([".git", ".effect-ci", "node_modules"])

const listing = (root: string, path: string): ReadonlyArray<string> | null => {
  const packages = !isAbsolute(path) && isInstalledDependency(path)
  try {
    return readdirSync(recordPath(root, path)).filter(name => (path !== "" || !ownEntries.has(name)) && !(packages && notInstalledFile(`${path}/${name}`))).sort()
  } catch {
    // A tool that keeps its cache in node_modules makes the folder: missing is as good as empty.
    return packages && basename(path) === "node_modules" ? [] : null
  }
}

/** The machine itself: devices and kernel state, never a file someone edits. */
const machine = /^\/(dev|proc|sys)(\/|$)/

/** Node's compile cache: `v24.20.0-x64-<hash>-<uid>/<source hash>`. */
const compileCache = String.raw`v\d+\.\d+\.\d+[^/]*-[a-z0-9]+-[0-9a-f]{8}(-\d+)?(/[0-9a-f]{1,8}(\.[^/]+)?)?`

/**
 * What tools keep for themselves in the temporary folder, by exact name. Each cached file is named by
 * its content or source, and what it was made from is a read (or an installed dependency) of its own.
 */
const temporary = [
  new RegExp(`^node-compile-cache(/${compileCache})?$`),
  // The compile cache Yarn 1 and other tools bring along (v8-compile-cache), which checks the source's hash too.
  /^v8-compile-cache-\d+(\/[^/]+(\/[^/]+\.(BLOB|MAP|LOCK))?)?$/,
  // The `node` and `yarn` commands Yarn 1 writes for each run: a new folder every time.
  /^yarn--\d{13}-0\.\d+(\/(node|yarn))?$/,
  // What Vite+ copies out of its installed package on first use: its native module, shell and tracer (up to 32 hex digits, 64 since 1.12; no leading zeros).
  /^vp_run-\d+(\/[a-z_]+_[0-9a-f]{16,64}(\.[a-z]+)?)?$/,
]

const npmCacheFolder = () => process.env.npm_config_cache || process.env.NPM_CONFIG_CACHE || join(homedir(), ".npm")

/** npm's own log of a run. */
const npmLog = /^\d{4}-\d\d-\d\dT\d\d_\d\d_\d\d_\d{3}Z-debug-\d+\.log$/

/** Whether a path outside the checkout is a tool's own cache or log, where that tool keeps it. */
export const toolFiles = (written: ReadonlySet<string>): (path: string) => boolean => {
  const { env } = process
  const real = (path: string) => { try { return realpathSync(path) } catch { return path } }
  const below = (folder: string, path: string) => path === folder ? "" : path.startsWith(`${folder}/`) ? path.slice(folder.length + 1) : undefined
  const named = (folder: string, names: ReadonlyArray<RegExp>) => both(folder).map(at => (path: string) => {
    const name = below(at, path)
    return name !== undefined && names.some(pattern => pattern.test(name))
  })
  // As given, and with links followed: a trace may name either.
  const both = (path: string) => [resolve(path), real(path)]
  const npmCache = npmCacheFolder()
  const npmLogs = both(env.npm_config_logs_dir || env.NPM_CONFIG_LOGS_DIR || join(npmCache, "_logs"))
  const npmChecked = both(npmCache).map(folder => join(folder, "_update-notifier-last-checked"))
  // npm writes its log beside older ones, then lists that folder to delete some, and looks at each of those first. It may
  // end before it deleted one, and the next npm does. Only a run in which npm wrote its own log has any of this.
  const log = (path: string) => npmLogs.includes(dirname(path)) && npmLog.test(basename(path))
  const logged = [...written].some(log)
  const rules = [
    ...named(tmpdir(), temporary),
    // A task that Vite+ caches gets no TMPDIR.
    ...named("/tmp", temporary),
    ...(env.NODE_COMPILE_CACHE ? named(env.NODE_COMPILE_CACHE, [new RegExp(`^(${compileCache})?$`)]) : []),
    (path: string) => logged && (npmLogs.includes(path) || log(path)),
    // When npm last looked for a newer npm.
    (path: string) => npmChecked.includes(path),
  ]
  return path => rules.some(rule => rule(path))
}

/**
 * What a traced run read (files) and listed (folders), relative to `root`, with the lockfiles from
 * `cwd` up to `root` when it read an installed dependency.
 *
 * With `before`, what the run made is left out: it is an output, even when the run read it back.
 * Installed files are inputs like any other: an install script may have generated one from the
 * project's own files, so no lockfile stands for its content.
 * Without it (a runner that can't read the checkout, such as a Cloudflare Container), every path
 * stays: one that was in the checkout first is an input, and one that wasn't matches no commit.
 * Installed files are only named by their folders (`packages`): the runner has to know what made them.
 */
export const tracedInputs = (root: string, cwd: string, trace: Pick<RawTrace, "reads" | "readDirs" | "writes">, before?: Before) => {
  const written = new Set(trace.writes.map(path => inside(root, path)).filter(path => path !== undefined))
  const installs = notInstalls(written)
  const tracked = (path: string) => before?.tracked.has(path) === true
  const cache = (path: string) => !tracked(path) && installs(path)
  const writes = new Set([...written].filter(path => !cache(path)))
  const git = gitPaths(root)
  let installed = false
  const wasThere = (path: string) => !before || before.files.has(path) || before.folders.has(path)
  // Not there before: the run wrote it, or it is inside a folder the run made (the tracer misses
  // some writes, such as macOS `cp`).
  const made = (path: string) => {
    if (wasThere(path)) return false
    if (writes.has(path)) return true
    for (const folder of ancestors(path)) if (writes.has(folder) && !wasThere(folder)) return true
    return false
  }
  // A folder that only exists because the run wrote below it.
  const parents = new Set<string>()
  if (before) for (const path of writes) for (const folder of ancestors(path)) if (!wasThere(folder)) parents.add(folder)
  const input = (path: string): string | undefined => {
    const relativePath = inside(root, path)
    if (before && relativePath !== undefined && isInstalledDependency(relativePath) && !tracked(relativePath)) {
      if (!toolCache(relativePath)) installed = true
      // A run that installs is never recorded, so these were there, unless the run made the folder they are in.
      const holder = dirname(packagesFolder(relativePath))
      return notInstalledInput(relativePath, file => written.has(file)) || made(holder) || parents.has(holder) ? undefined : relativePath
    }
    if (relativePath === undefined || made(relativePath) || parents.has(relativePath)) return undefined
    // Whatever its folder is called: no install brings back a file Git tracks.
    if (tracked(relativePath)) return relativePath
    if (toolCache(relativePath)) return undefined
    if (!isInstalledDependency(relativePath)) return relativePath
    if (!before) packages.add(packagesFolder(relativePath))
    installed = true
    return undefined
  }
  // The node_modules folders it read. Without `before`, nothing says which of their files Git tracks.
  const packages = new Set<string>()
  const own = toolFiles(new Set(trace.writes.map(path => resolve(root, path))))
  const files = new Set<string>(), dirs = new Set<string>(), outside = new Set<string>(), outsideDirs = new Set<string>()
  const sort = (inner: Set<string>, outer: Set<string>, listed: boolean) => (path: string) => {
    const absolute = isAbsolute(path) ? resolve(path) : resolve(root, path)
    if (listed && absolute === root) return void inner.add("")
    // Most paths: in the checkout, and not Git's.
    if (absolute.startsWith(`${root}/`) && !absolute.startsWith(`${root}/.git`)) {
      const found = input(absolute)
      return void (found !== undefined && inner.add(found))
    }
    const data = git.name(absolute)
    if (data !== undefined) return void (data && inner.add(data))
    const below = relative(root, absolute)
    if (below === "" || !(below.startsWith("..") || isAbsolute(below))) {
      const found = input(absolute)
      if (found !== undefined) inner.add(found)
    } else if (!machine.test(absolute) && !own(absolute)) outer.add(absolute)
  }
  trace.reads.forEach(sort(files, outside, false))
  trace.readDirs.forEach(sort(dirs, outsideDirs, true))
  // It was there and the run wrote it: an input too when Git tracks it, or the run also read it.
  if (before) for (const path of writes) if (before.files.has(path) && tracked(path)) files.add(path)
  const lockfilePaths: Array<string> = []
  if (installed) for (let directory = cwd; ; directory = dirname(directory)) {
    for (const lockfile of Object.keys(lockfiles)) {
      const relativePath = inside(root, join(directory, lockfile))
      if (relativePath !== undefined) lockfilePaths.push(relativePath)
    }
    if (relative(root, directory) === "" || dirname(directory) === directory) break
  }
  return { files: [...files], dirs: [...dirs], outside: [...outside], outsideDirs: [...outsideDirs], lockfiles: lockfilePaths, writes, packages: [...packages] }
}

/** Git state a run changed besides its index and objects: a replay wouldn't change it again. */
const changedGit = (root: string, trace: RawTrace): string | undefined => {
  const git = gitPaths(root)
  // What it read of Git's data where it moved it is under a name that doesn't say so.
  if (trace.moves?.some(([from]) => git.name(resolve(root, from)) !== undefined)) return "it moves Git's data"
  const changed = trace.writes.map(path => git.name(isAbsolute(path) ? resolve(path) : resolve(root, path)))
    .find(name => name && !isIndex(name) && !name.endsWith(".lock"))
  return changed && `it changes Git's '${changed}'`
}

/** `trace.generated`, relative to the root. */
const generatedIn = (root: string, trace: RawTrace): ReadonlySet<string> => new Set(trace.generated?.map(path => inside(root, path) ?? ""))

/** Why a finished run can't be cached, or undefined when it can. `install`: its command, when no secret was given to it. */
export const uncacheable = (root: string, trace: RawTrace, before?: Before, install?: string): string | undefined => {
  // A failed command never gets here: the tracer exits with its status, so the run fails first.
  const hidden = hiddenProgram(trace)
  if (trace.incomplete && (hidden === undefined || !before)) return incompleteText(trace)
  // A package manager owns installed dependencies, and keeps an up-to-date install fast.
  const written = trace.writes.map(path => inside(root, path) ?? "")
  const cache = notInstalls(written)
  const generated = generatedIn(root, trace)
  const installs = written.filter(path => isInstalledDependency(path) && !cache(path) && !generated.has(path))
  if (installs.length > 0 && !(install && startsOver.test(install) && installs.every(path => !before?.tracked.has(packagesFolder(path))))) return "it installs dependencies"
  const git = changedGit(root, trace)
  if (git) return git
  // The tracer doesn't see a removal, and a replay wouldn't repeat it.
  if (before) for (const path of before.files.keys()) if (before.tracked.has(path) && !isPresent(join(root, path))) return `it removes '${path}'`
  if (hidden !== undefined && before) {
    const changed = checkoutState(root, before)
    if ("changed" in changed) return `${incompleteText(trace)}, and '${changed.changed}' changed while it ran`
  }
  return undefined
}

/** Why a trace doesn't tell everything, for people: a program by its name, not its path. */
export const incompleteText = (trace: RawTrace): string | undefined => {
  const hidden = hiddenProgram(trace)
  return hidden === undefined ? trace.incomplete ?? undefined : `it ran ${basename(hidden)}, whose reads macOS hides`
}

/** The program that kept a trace from telling everything, when that is all that is missing from it. */
const hiddenProgram = (trace: RawTrace): string | undefined => trace.incomplete?.match(/^it ran (.+), whose reads macOS hides$/)?.[1]

/** What Turborepo and Effect CI keep for themselves: logs, a summary of each run, and results named by what they were made
 * from. As a tool's cache in `node_modules`, it is no input, unless Git tracks it. */
const toolState = /(^|\/)(\.turbo|\.effect-ci)(\/|$)/
/** The digest of `wholeCheckout` now or, given what was there `before` a run, the first thing that changed since. */
const checkoutState = (root: string, before?: Before): { readonly digest: string } | { readonly changed: string } => {
  const hash = createHash("sha256"), { found, folders, installed } = projectFiles(root), staged = stagedTree(root)
  const tracked = new Set(staged ? stagedPaths(staged) : found)
  const input = (path: string) => !toolState.test(path) || tracked.has(path)
  const add = (...values: ReadonlyArray<unknown>) => hash.update(`${JSON.stringify(values)}\n`)
  const since = (stat: Stats) => before !== undefined && stat.ctimeMs > before.at
  for (const path of [...found].filter(input).sort()) {
    const at = join(root, path), stat = lstatSync(at, { throwIfNoEntry: false })
    if (!stat) return { changed: path }
    const large = stat.size > 64 * 1024 * 1024
    const digest = large ? `${stat.ino} ${stat.size} ${stat.mode} ${stat.mtimeMs} ${stat.ctimeMs}` : remembered(root, path)
    // One Git tracks may have been changed and put back while the command read it.
    if (before && ((large || before.tracked.has(path)) && since(stat) || (!large && before.files.get(path) !== digest))) return { changed: path }
    add(path, digest, stat.isSymbolicLink() ? readlinkSync(at) : "")
  }
  for (const path of [...folders].filter(input).sort()) {
    if (before && !before.folders.has(path)) return { changed: path }
    add(path)
  }
  if (before) for (const path of [...before.files.keys(), ...before.folders]) if (input(path) && !isPresent(join(root, path))) return { changed: path }
  // By their times: any write changes one, and there are too many to read.
  const packages = (folder: string): string | undefined => {
    for (const entry of readdirSync(join(root, folder), { withFileTypes: true }).sort((a, b) => a.name < b.name ? -1 : 1)) {
      const path = `${folder}/${entry.name}`, stat = lstatSync(join(root, path), { throwIfNoEntry: false })
      if (notInstalledFile(path)) continue
      // A tool may keep a file of its own in `node_modules` for a moment.
      if (!stat || (since(stat) && !(stat.isDirectory() && entry.name === "node_modules"))) return path
      if (stat.isDirectory()) {
        add(path, stat.mode)
        const changed = packages(path)
        if (changed !== undefined) return changed
      } else add(path, stat.ino, stat.size, stat.mode, stat.mtimeMs, stat.ctimeMs)
    }
    return undefined
  }
  for (const folder of installed.sort()) {
    const changed = packages(folder)
    if (changed !== undefined) return { changed }
  }
  const git = gitPaths(root)
  const refs = (name: string): ReadonlyArray<string> => {
    try { return readdirSync(git.path(name), { withFileTypes: true }).flatMap(entry => entry.isDirectory() ? refs(`${name}/${entry.name}`) : [`${name}/${entry.name}`]).sort() } catch { return [] }
  }
  for (const name of [".git", ".git/common"].flatMap(folder => [...["HEAD", "MERGE_HEAD", "config", "config.worktree", "packed-refs", "shallow"].map(file => `${folder}/${file}`), ...refs(`${folder}/refs`), ...refs(`${folder}/info`)])) {
    const stat = statSync(git.path(name), { throwIfNoEntry: false })
    if (stat && since(stat)) return { changed: name }
    add(name, fileDigest(root, name))
  }
  const index = staged && sha256(staged)
  if (before && index !== before.index) return { changed: ".git/index" }
  add(index, release(), programIdentity("node", root, process.env), programIdentity("npm", root, process.env))
  // The programs, not their times: rbenv writes its own anew for every shell.
  for (const folder of new Set<string>((process.env.PATH ?? "").split(":").map((folder: string) => resolve(root, folder)))) try {
    add(realpathSync(folder))
    for (const name of readdirSync(folder).sort()) {
      const at = join(folder, name), stat = lstatSync(at, { throwIfNoEntry: false })
      add(name, stat?.isSymbolicLink() ? [readlinkSync(at), existsSync(at) && realpathSync(at)] : stat?.isFile() ? stat.size : "")
    }
  } catch { /* No such folder. */ }
  return { digest: hash.digest("hex") }
}
const checkoutDigest = (root: string): string => {
  const state = checkoutState(root)
  return "digest" in state ? state.digest : `changing ${randomUUID()}`
}

/** What was in the checkout just before a command ran (see `beforeRun`). */
export interface Before {
  /** Every file and its digest, relative to the root; one too costly to read never matches. Installed
   * dependencies, Git's and Effect CI's own state are left out, unless Git tracks the file. */
  readonly files: ReadonlyMap<string, string | null>
  readonly folders: ReadonlySet<string>
  /** What Git tracks, and the folders that hold it. Without Git, every file counts as tracked. */
  readonly tracked: ReadonlySet<string>
  /** Git's staged tree. */
  readonly index: string | null
  /** The file system's time then, in ms. */
  readonly at: number
}

/** Every file and folder of the checkout, without installed dependencies, Git's and Effect CI's own state. */
const projectFiles = (root: string) => {
  const found = new Set<string>(), folders = new Set<string>(), installed: Array<string> = []
  const visit = (folder: string) => {
    let entries
    try { entries = readdirSync(join(root, folder), { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      const path = folder ? `${folder}/${entry.name}` : entry.name
      if (entry.name === "node_modules" && entry.isDirectory()) installed.push(path)
      if (entry.name === "node_modules" || entry.name === ".git") continue
      if (path === ".effect-ci/cache") continue
      if (entry.isDirectory()) {
        folders.add(path)
        visit(path)
      } else found.add(path)
    }
  }
  visit("")
  return { found, folders, installed }
}

/**
 * Looks at the checkout just before a command runs. A trace says which files the command wrote, not
 * whether they were there first, and a file that was is an input: the command may have read it,
 * appended to it or replaced it.
 */
export const beforeRun = (root: string): Before => {
  const { found, folders } = projectFiles(root)
  const staged = stagedTree(root)
  const tracked = new Set<string>()
  for (const path of staged ? stagedPaths(staged) : found) {
    tracked.add(path)
    for (const folder of ancestors(path)) tracked.add(folder)
    if (isPresent(join(root, path))) {
      found.add(path)
      for (const folder of ancestors(path)) folders.add(folder)
    }
  }
  const files = new Map<string, string | null>()
  // A large build output is not worth reading before every command: a run that reads and rewrites such a
  // file isn't recorded. Without Git nothing says which files are the project's, so the limit holds for all.
  let unread = 256 * 1024 * 1024
  for (const path of found) files.set(path, (staged && tracked.has(path)) || (unread -= sizeOf(join(root, path))) > 0 ? remembered(root, path) : `unread ${randomUUID()}`)
  const clock = join(ensureCacheDirectory(root), `clock-${randomUUID()}`)
  writeFileSync(clock, "")
  const at = statSync(clock).ctimeMs
  rmSync(clock)
  return { files, folders, tracked, index: staged && sha256(staged), at }
}

/** Whether a path is there, a dangling link too. */
const isPresent = (path: string): boolean => { try { lstatSync(path); return true } catch { return false } }

const sizeOf = (path: string): number => { try { return statSync(path).size } catch { return 0 } }

const contents = new Map<string, { readonly stamp: string; readonly digest: string | null }>()
/** A file's digest, remembered while its times, size and mode stay the same. */
const remembered = (root: string, path: string): string | null => {
  const at = join(root, path)
  let stamp: string
  try {
    const { ino, size, mode, mtimeMs, ctimeMs } = statSync(at)
    stamp = `${ino} ${size} ${mode} ${mtimeMs} ${ctimeMs}`
    // Changed just now: another write in the same clock tick would look the same.
    if (Date.now() - ctimeMs < 2000) return fileDigest(root, path)
  } catch { return fileDigest(root, path) }
  const known = contents.get(at)
  if (known?.stamp === stamp) return known.digest
  const digest = fileDigest(root, path)
  contents.set(at, { stamp, digest })
  return digest
}

/** An input's digest. A step reads thousands of installed files, which rarely change. */
const inputDigest = (root: string, path: string): string | null =>
  !isAbsolute(path) && isInstalledDependency(path) ? remembered(root, path) : fileDigest(root, path)

/**
 * The first input that changed while the command ran, or undefined. The command may have read it
 * before the change, so the run never stands for the checkout it left.
 */
export const changedWhileRunning = (root: string, record: Pick<TraceRecord, "files" | "outputs">, before: Before): string | undefined => Object.keys(record.files).find(path => {
  if (isIndex(path)) return record.files[path] !== before.index
  // The run changed it itself.
  if (path in record.outputs || isVitePlusNodes(path)) return false
  try {
    const stat = statSync(recordPath(root, path))
    return !stat.isDirectory() && stat.ctimeMs > before.at
  } catch {
    // Gone. The run may have removed it (the tracer doesn't say), so the record holds it as it was before;
    // `uncacheable` refuses a tracked one. Outside the checkout, a run's own temporary files come and go.
    return before.tracked.has(path) && before.files.has(path)
  }
})

/** Where secrets may be in one run's checkout. Each run has its own: another run in this process says nothing about it.
 *
 * The rule: a file may hold a secret when a command given one wrote it, when it was written while such a command left no
 * record, or when it holds a value the run resolved, until a recorded command writes it without one. Moving it or adding
 * to it changes nothing. Whatever reads such a file isn't stored. What the commit holds already is no news to a cache. */
export interface SecretWrites {
  readonly run: string
  /** Files that may hold one, and why. Kept for later runs, by name and by file: a moved file is the same file. */
  readonly files: Map<string, string>
  readonly ids: Set<string>
  /** What a recorded command wrote without one, or a replay put back, and when. */
  readonly clean: Map<string, number>
  /** The secret values this run resolved. */
  readonly values: Iterable<string>
  readonly started: number
  /** From when to when, by root: what earlier runs left, and this one. */
  readonly unseen: Map<string, Array<readonly [from: number, to: number]>>
  /** The files of the checked-out commit, by root. */
  readonly committed: Map<string, ReadonlyMap<string, string>>
}
/** `unseen`: from when to when files were written with a secret around and no record. One without an end is a run still
 * going, or killed: it is on disk before the first command that gets a secret starts. */
interface KeptWrites {
  readonly files: Readonly<Record<string, string>>
  readonly unseen: ReadonlyArray<{ readonly from: number; readonly to?: number; readonly run?: string; readonly pid?: number }>
}
export const secretWrites = (values: Iterable<string> = []): SecretWrites =>
  ({ run: randomUUID(), files: new Map(), ids: new Set(), clean: new Map(), values, started: Date.now(), unseen: new Map(), committed: new Map() })

const byCommand = "a command given a secret wrote it"
const fileId = (path: string): string | undefined => {
  try { const { ino, birthtimeMs } = lstatSync(path); return `${ino} ${birthtimeMs}` } catch { return undefined }
}
const keptPath = (root: string) => join(recordsDirectory(root), "secret-writes.json")
const readKept = (root: string): KeptWrites => {
  try { return JSON.parse(readFileSync(keptPath(root), "utf8")) as KeptWrites } catch { return { files: {}, unseen: [] } }
}
const keep = (root: string, change: (kept: KeptWrites) => KeptWrites): void => {
  const kept = change(readKept(root)), ended = kept.unseen.filter(({ to }) => to !== undefined)
  // Old ones are joined, which only suspects more files.
  const unseen = ended.length > 200
    ? [{ from: Math.min(...ended.slice(0, -199).map(({ from }) => from)), to: Math.max(...ended.slice(0, -199).map(({ to }) => to!)) }, ...ended.slice(-199), ...kept.unseen.filter(({ to }) => to === undefined)]
    : kept.unseen
  ensureStateDirectory(root)
  const own = `${keptPath(root)}.${randomUUID()}`
  writeFileSync(own, JSON.stringify({ files: kept.files, unseen }))
  renameSync(own, keptPath(root))
}
const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true } catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM" } }
/** What earlier runs left, read once a run. */
const earlierWrites = (secrets: SecretWrites, root: string): Array<readonly [number, number]> => {
  const known = secrets.unseen.get(root)
  if (known) return known
  let kept = readKept(root)
  // Killed: what it had started may have written until now.
  const killed = (entry: KeptWrites["unseen"][number]) => entry.to === undefined && entry.run !== secrets.run && !alive(entry.pid ?? 0)
  if (kept.unseen.some(killed)) {
    keep(root, now => ({ ...now, unseen: now.unseen.map(entry => killed(entry) ? { from: entry.from, to: secrets.started } : entry) }))
    kept = readKept(root)
  }
  const unseen = kept.unseen.filter(({ run }) => run !== secrets.run).map(({ from, to }) => [from, to ?? Infinity] as const)
  secrets.unseen.set(root, unseen)
  for (const [path, id] of Object.entries(kept.files)) {
    secrets.ids.add(id)
    if (isPresent(join(root, path))) secrets.files.set(join(root, path), byCommand)
  }
  return unseen
}
/** A secret is about to be given to a command, or was to a step's code. On disk first: a run that is killed says no more. */
export const secretGiven = (secrets: SecretWrites, root: string): void => {
  // The checkout is on another machine (a workflow in a Worker, its commands in a Container): no records are kept for it here.
  if (!existsSync(root)) return
  earlierWrites(secrets, root)
  if (readKept(root).unseen.some(({ run }) => run === secrets.run)) return
  keep(root, kept => ({ ...kept, unseen: [...kept.unseen, { from: Date.now(), run: secrets.run, pid: process.pid }] }))
}
/** What a replay put back was stored, so it holds none. */
export const restored = (secrets: SecretWrites, root: string, record: Pick<TraceRecord, "outputs">): void => {
  for (const path of Object.keys(record.outputs)) isClean(secrets, join(root, path))
}
const isClean = (secrets: SecretWrites, absolute: string): void => {
  secrets.files.delete(absolute)
  const id = fileId(absolute)
  if (id === undefined) return
  secrets.ids.delete(id)
  secrets.clean.set(id, statSync(absolute).ctimeMs)
}
/** A command given a secret writes, or wrote since `from`, what nobody records; so may what runs after it. */
export const unseenWrites = (secrets: SecretWrites, root: string, from = Date.now(), to = Infinity): void => {
  if (!existsSync(root)) return
  secretGiven(secrets, root)
  const unseen = earlierWrites(secrets, root)
  if (!unseen.some(([start, to]) => to === Infinity && start <= from)) unseen.push([from, to])
}
/** The run ended: what is written in the checkout from now on isn't its. Workflow code can write a secret too,
 * which no trace shows: a file the run changed that holds one is found now, for later runs.
 * Returns the values it found, each with its files. */
export const endWrites = (secrets: SecretWrites): ReadonlyMap<string, ReadonlyArray<string>> => {
  const found = new Map<string, Array<string>>()
  for (const root of new Set([...secrets.unseen.keys(), cacheRoot(process.cwd())])) try {
    const kept = readKept(root), own = kept.unseen.some(({ run }) => run === secrets.run)
    const moved = Object.entries(kept.files).filter(([path, id]) => fileId(join(root, path)) !== id && !isPresent(join(root, path)))
    const values = [...secrets.values].some(value => value.length >= 4)
    const held: Record<string, string> = {}
    if (moved.length || values) {
      const ids = new Set(moved.map(([, id]) => id))
      for (const path of projectFiles(root).found) {
        const absolute = join(root, path), id = fileId(absolute)
        if (id === undefined) continue
        if (ids.has(id) || (values && statSync(absolute, { throwIfNoEntry: false })?.ctimeMs! >= secrets.started - 50 && holdsValue(secrets, absolute, value => { if (!isCommitted(secrets, root, path)) found.set(value, [...found.get(value) ?? [], path]) }) && !isCommitted(secrets, root, path))) held[path] = id
      }
    }
    const unseen = (secrets.unseen.get(root) ?? []).filter(([from]) => from >= secrets.started - 50)
    if (own || moved.length || Object.keys(held).length) {
      const gone = new Set(moved.map(([path]) => path))
      keep(root, now => ({
        files: { ...Object.fromEntries(Object.entries(now.files).filter(([path]) => !gone.has(path))), ...held },
        unseen: [...now.unseen.filter(({ run }) => run !== secrets.run), ...unseen.map(([from, to]) => ({ from, to: Math.min(to, Date.now()) }))],
      }))
    }
  } catch { /* A checkout that can't be written holds no records either. */ }
  return found
}
/** Whether a file has one of the run's secret values in it, as it is or as JSON writes it. `each`: called with those it has. */
const holdsValue = (secrets: SecretWrites, absolute: string, each?: (value: string) => void): boolean => {
  const values = [...secrets.values].filter(value => value.length >= 4)
  if (values.length === 0) return false
  try {
    const content = readFileSync(absolute, "utf8")
    const held = values.filter(value => content.includes(value) || content.includes(JSON.stringify(value).slice(1, -1)))
    if (each) held.forEach(each)
    return held.length > 0
  } catch { return false }
}
/** Whether a file is as the checked-out commit has it. The commit as the run first saw it: a step may commit too. */
const isCommitted = (secrets: SecretWrites, root: string, path: string): boolean => {
  let files = secrets.committed.get(root)
  if (!files) {
    let listed = ""
    try { listed = execFileSync("git", ["ls-tree", "-r", "-z", "HEAD"], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 1024 * 1024 * 1024 }) } catch { /* no Git, or no commit */ }
    files = new Map(listed.split("\0").filter(Boolean).map(entry => [entry.slice(entry.indexOf("\t") + 1), entry.slice(0, entry.indexOf("\t")).split(" ")[2]!]))
    secrets.committed.set(root, files)
  }
  const blob = files.get(path)
  if (!blob) return false
  try {
    const content = readFileSync(join(root, path))
    return createHash(blob.length === 64 ? "sha256" : "sha1").update(`blob ${content.length}\0`).update(content).digest("hex") === blob
  } catch { return false }
}
/** Why a file may hold a secret, by what wrote it. Clocks and file times differ a little. */
const markedWrite = (secrets: SecretWrites, root: string, path: string): string | undefined => {
  const unseen = earlierWrites(secrets, root)
  if (secrets.ids.size === 0 && secrets.files.size === 0 && unseen.length === 0) return undefined
  const absolute = join(root, path)
  let stat
  try { stat = statSync(absolute) } catch { return undefined }
  const id = `${stat.ino} ${stat.birthtimeMs}`
  if (!stat.isFile() || secrets.clean.get(id) === stat.ctimeMs) return undefined
  const why = secrets.files.get(absolute) ?? (secrets.ids.has(id) ? byCommand
    // Packages come from a registry: an install that was given a token doesn't make every one suspect.
    : !isInstalledDependency(path) && unseen.some(([from, to]) => stat.ctimeMs >= from - 50 && stat.ctimeMs <= to + 50) ? "it was written while a command given a secret left no record" : undefined)
  return why !== undefined && !isCommitted(secrets, root, path) ? why : undefined
}
/** Why a file may hold a secret, or undefined. */
export const mayHoldSecret = (secrets: SecretWrites, root: string, path: string): string | undefined =>
  markedWrite(secrets, root, path) ??
    (!isInstalledDependency(path) && holdsValue(secrets, join(root, path)) && !isCommitted(secrets, root, path) ? "it holds a secret's value" : undefined)

/** The files that may hold a secret before a command runs. */
type Held = ReadonlyMap<string, { readonly path: string; readonly why: string; readonly size: number; readonly mtimeMs: number; readonly digest: string }>
export const heldBefore = (secrets: SecretWrites, root: string, before: Before): Held => {
  const held = new Map<string, { path: string; why: string; size: number; mtimeMs: number; digest: string }>()
  const unseen = earlierWrites(secrets, root)
  if (secrets.ids.size === 0 && secrets.files.size === 0 && unseen.length === 0) return held
  for (const path of before.files.keys()) {
    const why = markedWrite(secrets, root, path), absolute = join(root, path)
    if (why === undefined) continue
    const { size, mtimeMs } = statSync(absolute), id = fileId(absolute)!
    held.set(id, { path, why, size, mtimeMs, digest: size > 256 * 1024 * 1024 ? "" : sha256(readFileSync(absolute)) })
    // A command that moves it gives it a new time.
    secrets.ids.add(id)
  }
  return held
}
/** Whether a file a command wrote still has what it had: the command moved it, or added to it. Written anew, even with the
 * same content, it has what this command put there. */
const stillHeld = (held: Held, absolute: string, path: string): string | undefined => {
  const was = held.get(fileId(absolute) ?? "")
  if (!was) return undefined
  const { size, mtimeMs } = statSync(absolute)
  if (size < was.size || (path === was.path && size === was.size && mtimeMs !== was.mtimeMs)) return undefined
  return was.digest === "" || sha256(readFileSync(absolute).subarray(0, was.size)) === was.digest ? was.why : undefined
}

/** Why a record would keep a secret: it names a file that may hold one. Its files aren't stored, so it must not be either. */
export const holdsSecret = (secrets: SecretWrites, root: string, record: Pick<TraceRecord, "files" | "outputs">): string | undefined => {
  for (const path of [...Object.keys(record.files), ...Object.keys(record.outputs)]) {
    const why = secrets.files.get(join(root, path))
    if (why !== undefined) return `'${path}' may hold a secret: ${why}`
  }
  return undefined
}
/** Why a value a step's code returned or was given may hold a secret: it is in a file that may hold one. */
export const valueHoldsSecret = (secrets: SecretWrites, root: string, value: unknown): string | undefined => {
  const texts = new Set<string>(), seen = new Set<unknown>()
  const visit = (item: unknown): void => {
    if (typeof item === "string") { if (item.trim().length >= 4) texts.add(item.trim()) }
    else if (typeof item === "object" && item !== null && !seen.has(item)) {
      seen.add(item)
      for (const [key, inner] of Object.entries(item)) { visit(key); visit(inner) }
    }
  }
  visit(value)
  if (texts.size === 0 || (earlierWrites(secrets, root).length === 0 && secrets.ids.size === 0 && secrets.files.size === 0)) return undefined
  for (const path of projectFiles(root).found) {
    const why = markedWrite(secrets, root, path)
    if (why === undefined) continue
    let content = ""
    try { content = readFileSync(join(root, path), "utf8").trim() } catch { continue }
    // A short word may be in any file; the whole of one is what the step read.
    if ([...texts].some(text => (content.length >= 4 && text.includes(content)) || (text.length >= 8 && content.includes(text))))
      return `what it returned or was given is in '${path}', which may hold a secret: ${why}`
  }
  return undefined
}

/** `trace` with everything its reads may have led to through the links the command made: they may be gone by now. */
const throughOwnLinks = (root: string, trace: RawTrace, before: Before): RawTrace => {
  if (!trace.links?.length && !trace.moves?.length) return trace
  const real = realpathSync(root), known: Array<readonly [string, string]> = []
  if (trace.moves?.length) for (const path of before.files.keys()) if (lstatSync(join(real, path), { throwIfNoEntry: false })?.isSymbolicLink()) known.push([join(real, path), readlinkSync(join(real, path))])
  const follow = linkFollower({ lstatSync, readlinkSync }, trace, known)
  const all = (paths: ReadonlyArray<string>) => [...new Set(paths.flatMap(path => {
    const led = isAbsolute(path) && !machine.test(path) ? follow(path).paths : []
    return led.length > 1 ? [path, ...led.map(one => one === real || one.startsWith(`${real}/`) ? root + one.slice(real.length) : one)] : [path]
  }))]
  // Everything in a folder that was moved may have been read or listed where it went.
  const moved = (trace.moves ?? []).flatMap(([from]) => follow(from).paths.map(path => `${relative(real, path)}/`))
  const within = (paths: Iterable<string>) => moved.length === 0 ? [] : [...paths].filter(path => moved.some(folder => `${path}/`.startsWith(folder))).map(path => join(root, path))
  return { ...trace, reads: [...all(trace.reads), ...within(before.files.keys())], readDirs: [...all(trace.readDirs), ...within(before.folders)] }
}

/**
 * The record for a finished run, or undefined when it can't be cached: see `uncacheable`, or it
 * read nothing in the checkout (so there is nothing to invalidate it).
 */
export const recordRun = (root: string, cwd: string, command: string, trace: RawTrace, before: Before, secrets: SecretWrites, bound: boolean, held: Held = new Map()): TraceRecord | undefined => {
  const hidden = hiddenProgram(trace)
  // What it may have copied from a file that holds a secret, nothing tells.
  const secretAround = hidden !== undefined && (bound || held.size > 0 || [...secrets.values].some(value => value.length >= 4))
  // Undefined when nobody can say where its links lead.
  const through = () => { try { return throughOwnLinks(root, trace, before) } catch { return undefined } }
  const followed = trace.incomplete && hidden === undefined ? trace : through()
  if (secretAround || !followed || uncacheable(root, trace, before, bound ? undefined : command)) {
    if (bound) unseenWrites(secrets, root, before.at)
    // It may have copied one.
    else if (held.size) unseenWrites(secrets, root, before.at, Date.now())
    return undefined
  }
  const inputs = tracedInputs(root, cwd, followed, before)
  // The packages an install made: it deleted what was there, and they aren't copied.
  const generated = generatedIn(root, trace)
  const made = new Set([...inputs.writes].filter(path => isInstalledDependency(path) && !generated.has(path)).map(packagesFolder).filter(folder => existsSync(join(root, folder)))), own = (path: string) => isInstalledDependency(path) && made.has(packagesFolder(path))
  const installed: Record<string, Installed["folders"][string]> = {}
  for (const folder of made) { const left = installedFolder(root, folder); if (left) installed[folder] = left }
  const writes = new Set([...inputs.writes].filter(path => !own(path)))
  const files: Record<string, string | null> = {}
  const dirs: Record<string, ReadonlyArray<string> | null> = {}
  // One the run rewrote or removed is what it was before.
  for (const path of inputs.files) if (!own(path)) files[path] = before.files.has(path) && (writes.has(path) || !isPresent(join(root, path))) ? before.files.get(path)! : inputDigest(root, path)
  for (const path of inputs.dirs) if (!own(path)) dirs[path] = listing(root, path)
  for (const path of inputs.lockfiles) if (existsSync(join(root, path))) files[path] = fileDigest(root, path)
  // A run's own writes outside the checkout aren't restored; what it read there must hold what it left.
  const read = hidden !== undefined || Object.keys(files).length > 0 || Object.keys(dirs).length > 0
  // npm's downloads say nothing about an install: the lockfile names each one by its hash.
  const downloads = `${join(npmCacheFolder(), "_cacache")}/`, download = (path: string) => made.size > 0 && `${path}/`.startsWith(downloads)
  for (const path of inputs.outside) if (!download(path)) files[path] = fileDigest(root, path)
  for (const path of inputs.outsideDirs) if (!download(path)) dirs[path] = listing(root, path)
  if (hidden !== undefined) {
    if (isAbsolute(hidden)) files[hidden] ??= fileDigest(root, hidden)
    files[wholeCheckout] = checkoutDigest(root)
    // The rest of the command may read what the program kept, such as Turborepo's summary of this very run.
    for (const path of Object.keys(files)) if (toolState.test(path) && !before.tracked.has(path)) delete files[path]
    for (const path of Object.keys(dirs)) if (toolState.test(path) && !before.tracked.has(path)) delete dirs[path]
  }
  // What a command given a secret wrote may hold it, and so may what a later command makes of that.
  const marked = new Set<string>(), clean = new Set<string>()
  const mark = (path: string, why: string) => {
    secrets.files.set(join(root, path), why)
    marked.add(path)
    const id = fileId(join(root, path))
    if (id) secrets.ids.add(id)
  }
  // As the command found them: it may have moved or rewritten one since.
  const found = new Map([...held.values()].map(({ path, why }) => [path, why]))
  let secret = bound ? byCommand : undefined
  for (const path of Object.keys(files)) {
    if (isAbsolute(path) || path.startsWith(".git/")) continue
    const why = found.get(path) ?? (files[path] === null || writes.has(path) ? undefined : mayHoldSecret(secrets, root, path))
    if (why === undefined) secrets.files.delete(join(root, path))
    else {
      secrets.files.set(join(root, path), why)
      if (!writes.has(path)) mark(path, why)
      secret ??= `it was made from '${path}', which may hold a secret`
    }
  }
  const outputs: Record<string, string> = {}
  const folders: Array<string> = []
  const blobs = join(ensureCacheDirectory(root), "blobs")
  // Everything inside a folder the command made is its output: tools such as tar, ditto, rsync and
  // `cp -c` write files the macOS tracer doesn't see. In one that was there (`mkdir -p`), only what the run changed;
  // a file in a folder it moved there keeps its older time.
  const onlyMade = new Set((trace.folders ?? []).map(path => inside(root, path)))
  const below = (path: string): Array<string> => readdirSync(join(root, path), { withFileTypes: true })
    .flatMap(entry => {
      const child = `${path}/${entry.name}`
      return toolCache(child) ? [] : entry.isDirectory() ? [child, ...below(child)] : [child]
    })
  for (const path of [...writes]) if (existsSync(join(root, path)) && lstatSync(join(root, path)).isDirectory())
    for (const child of below(path)) if (!own(child) && !(onlyMade.has(path) && before.folders.has(path) && (before.files.has(child) || before.folders.has(child)) && lstatSync(join(root, child)).ctimeMs < before.at)) writes.add(child)
  for (const path of writes) {
    const absolute = join(root, path)
    if (!existsSync(absolute)) continue
    if (lstatSync(absolute).isDirectory()) folders.push(path)
    if (!lstatSync(absolute).isFile()) continue
    const digest = contentDigest(absolute, lstatSync(absolute).mode)
    const why = secret ?? stillHeld(held, absolute, path) ?? (holdsValue(secrets, absolute) ? "it holds a secret's value" : undefined)
    if (why !== undefined && !isCommitted(secrets, root, path)) mark(path, why)
    else {
      isClean(secrets, absolute)
      clean.add(path)
      mkdirSync(blobs, { recursive: true })
      if (!existsSync(join(blobs, digest))) copyFileSync(absolute, join(blobs, digest))
    }
    outputs[path] = digest
  }
  // Before the caller decides on the record: a later run must know, whatever becomes of this one.
  const kept = readKept(root).files
  if (marked.size || [...clean].some(path => path in kept)) keep(root, now => ({ ...now, files: {
    ...Object.fromEntries(Object.entries(now.files).filter(([path]) => !clean.has(path))),
    ...Object.fromEntries([...marked].flatMap(path => { const id = fileId(join(root, path)); return id ? [[path, id]] : [] })) } }))
  // A path through a linked folder is listed under the real one.
  const wasThere = (path: string) => {
    if (before.files.has(path)) return true
    try { return before.files.has(relative(root, join(realpathSync(dirname(join(root, path))), basename(path)))) } catch { return true }
  }
  const replaced = Object.keys(outputs).filter(wasThere)
  if (!read && replaced.length === 0) return undefined
  return { version: 10, command, files, dirs, outputs, folders, replaced, ...(made.size ? { installed: { by: installedBy(root), folders: installed } } : {}) }
}

/** Whether this is a person's own machine: no host, no other CI. A reuse there may be wrong now and then, and `--force` is the answer. */
export const bestEffort = (env: NodeJS.ProcessEnv = process.env): boolean => !env.CI && !tracedEnvironment(env)

/**
 * The first input that changed since `record` ran, or undefined when every input matches. A file the
 * run wrote must be as the run found it when Git tracks it or the run read it (it is in `files`).
 * Any other must hold what the run left there, or be missing as it was before the run: anything else
 * is someone's change, which a replay would overwrite.
 */
export const changedInput = (root: string, record: Pick<TraceRecord, "files" | "dirs" | "outputs" | "replaced" | "folders" | "installed" | "env">): string | undefined => {
  if (record.env && !bestEffort()) return "where it runs"
  for (const [name, digest] of Object.entries(record.env ?? {})) if (variableDigest(name) !== digest) return `$${name}`
  const replaced = new Set(record.replaced)
  for (const [path, digest] of Object.entries(record.outputs)) {
    // An input too: what the step found there is checked below.
    if (path in record.files) continue
    const now = fileDigest(root, path)
    if (now !== digest && (now !== null || replaced.has(path))) return path
  }
  for (const [path, digest] of Object.entries(record.files))
    if (inputDigest(root, path) !== digest) return path
  // What the run itself put in a folder it listed is its output, there or not.
  const own = new Set([...Object.keys(record.outputs), ...record.folders ?? []])
  for (const [path, names] of Object.entries(record.dirs)) {
    const others = (list: ReadonlyArray<string> | null) => list?.filter(name => !own.has(path ? `${path}/${name}` : name)).join("\0")
    if (others(listing(root, path)) === others(names)) continue
    // The checkout itself has no name to show: what came or went in it.
    const now = path === "" ? listing(root, path) ?? [] : [], before = path === "" ? names ?? [] : []
    return [...now.filter(name => !before.includes(name)), ...before.filter(name => !now.includes(name))].find(name => !own.has(name)) ?? `${path}/`
  }
  return record.installed && changedInstall(root, record.installed)
}

/** What the workflow's own code read or listed, as an input; undefined for what says nothing about the project. */
export const codeInput = (root: string, kind: "file" | "folder", path: string): Pick<TraceRecord, "files" | "dirs"> | undefined => {
  let absolute = path
  try { absolute = join(realpathSync(dirname(path)), basename(path)) } catch { /* Its folder is missing too. */ }
  const git = gitPaths(root).name(absolute), below = inside(root, absolute)
  const name = git !== undefined ? git || undefined : absolute === root ? "" : below ?? (absolute.startsWith(`${root}/`) || machine.test(absolute) ? undefined : absolute)
  if (name === undefined) return undefined
  if (kind === "folder") return { files: {}, dirs: { [name]: listing(root, name) } }
  return name === "" ? undefined : { files: { [name]: fileDigest(root, name) }, dirs: {} }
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
    return record.version === 10 ? record : undefined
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

/** `record` with each path as the real one it leads to, and every link on the way: a commit changes those. */
export const throughLinks = (root: string, record: TracedPaths): TracedPaths => {
  const follow = linkFollower({ lstatSync, readlinkSync }), real = realpathSync(root), links: Record<string, unknown> = {}
  const name = (path: string) => path === real ? "" : path.startsWith(`${real}/`) ? path.slice(real.length + 1) : path
  const all = (paths: Readonly<Record<string, unknown>>) => Object.fromEntries(Object.entries(paths).map(([path, value]) => {
    const below = path.endsWith("/**") ? "/**" : "", led = follow(resolve(real, below ? path.slice(0, -3) : path))
    for (const link of led.through) links[name(link)] = null
    return [name(led.path) + below, value]
  }))
  const files = all(record.files), dirs = all(record.dirs), outputs = all(record.outputs ?? {})
  return { files: { ...links, ...files }, dirs, outputs }
}
