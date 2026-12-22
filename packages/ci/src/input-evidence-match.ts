// Pure input-evidence types and matching, with no Node imports, so a host Worker can
// share the receipt types without bundling the Node adapter.
import type { CheckCacheRequest } from "./index.ts"

/** What a passing run read, as Vite+ traced it, with content digests Effect CI computes. */
export type PathEvidence =
  | { readonly type: "file"; readonly sha256: string; readonly mayBeMissing?: true }
  | { readonly type: "dir"; readonly entries?: ReadonlyArray<string>; readonly mayBeMissing?: true }
  | { readonly type: "missing" }

/** The install behind the `node_modules` files a run read. Those files are in `inputs`, by content: an install
 * script may have generated them, so the lockfile alone never stands for them. */
export interface LockfileEvidence {
  /** Relative to the evidence root, such as `pnpm-lock.yaml`. */
  readonly path: string
  readonly sha256: string
  /** `package.json#packageManager` or `devEngines.packageManager` (such as `pnpm@10.18.0`),
   * else the manager the lockfile names. */
  readonly packageManager: string
  /** The installed files it read are in `inputs`. Evidence without this is older, and never matches. */
  readonly filesCompared?: true
}

export interface InputEvidence {
  /** The Vite+ workspace root, relative to the check's working directory. */
  readonly root: string
  /** The check's working directory, relative to that root, when it is not the root: a
   * monorepo package. A sibling package's check never matches it. */
  readonly directory?: string
  readonly inputs: Readonly<Record<string, PathEvidence>>
  /** The env vars the run's cache key includes, each unset (null). A run with one set leaves no
   * evidence: evidence is published, and even a hash lets anyone guess a short value. */
  readonly env: Readonly<Record<string, null>>
  /** The names of every variable that was set, sorted. Vite+ names only the ones a task declares or
   * its tool asked for that were set, so any set later may be one the run would have read. */
  readonly set: ReadonlyArray<string>
  /** Present when the run read `node_modules`. */
  readonly lockfile?: LockfileEvidence
  /** The files the run wrote, as Vite+ recorded them. Absent: unknown. Only a pass that wrote
   * nothing is skipped on its receipt; one that wrote files runs through Vite+, which restores them. */
  readonly writes?: ReadonlyArray<string>
}

/** The names of the set variables that count: not the ones a host, Vite+ or npm sets for itself, which
 * differ between a queue run and main's, nor a shell's own bookkeeping. */
export const setVariables = (env: Readonly<Record<string, string | undefined>>): ReadonlyArray<string> =>
  Object.keys(env).filter(name => env[name] !== undefined &&
    !/^(EFFECT_CI_(?!EVENT)|VP_|npm_(lifecycle|package)_)|^(npm_execpath|npm_node_execpath|npm_command|_|PWD|OLDPWD|SHLVL|AI_AGENT)$/.test(name)).sort()

/** Whether a pass is known to have written no files, so skipping it leaves the workspace as it would be. */
export const writesNothing = (evidence: InputEvidence): boolean =>
  Array.isArray(evidence.writes) && evidence.writes.length === 0

export interface SignedInputEvidence {
  readonly evidence: InputEvidence
  readonly signature: string
}

/** How the matcher reads a workspace. Paths are relative to the evidence root. */
export interface EvidenceFileSystem {
  readonly kind: (path: string) => "file" | "dir" | "missing" | "other"
  readonly sha256: (path: string) => string
  readonly entries: (path: string) => ReadonlyArray<string>
  /** The names of the variables that are set (see `setVariables`). */
  readonly set: ReadonlyArray<string>
  readonly packageManager: () => string | undefined
}

export const lockfiles = {
  "pnpm-lock.yaml": "pnpm",
  "package-lock.json": "npm",
  "yarn.lock": "yarn",
  "bun.lock": "bun",
  "bun.lockb": "bun",
} as const

/** Whether a traced path is inside an installed `node_modules`. */
export const isInstalledDependency = (path: string): boolean => path.split("/").includes("node_modules")

/** Paths a host never lists as read: what the install read stands for what is in node_modules, and `.effect-ci/` is
 * Effect CI's own. A commit that changes a file there (Git may track a fixture's node_modules) runs every check. */
export const neverListed = (path: string): boolean => isInstalledDependency(path) || path === ".effect-ci" || path.startsWith(".effect-ci/")

/** A tool's own cache inside node_modules, such as Vite's: not an install or an output. A run that reads a file
 * there without writing it depends on it: an install script may have made it. */
export const toolCache = (path: string): boolean => /(^|\/)node_modules\/\.(cache|vite|vite-temp|vitest-cache)(\/|$)/.test(path)

/** What a package manager writes there about its own install (when it ran, where its store is). The lockfile
 * stands for it: it differs between two installs of the same files. */
const installState = /(^|\/)node_modules\/(\.modules\.yaml|\.package-lock\.json|\.pnpm-(workspace|task-run)-state[^/]*|\.yarn-integrity|\.yarn-state\.yml|\.pnpm\/lock\.yaml)(\/|$)/

/** Whether a listed entry says nothing about the installed files themselves. */
export const notInstalledFile = (path: string): boolean => toolCache(path) || installState.test(path)

/** Whether an installed path a run read is no input: the package manager's notes, or a cache the run keeps itself. */
export const notInstalledInput = (path: string, wrote: (path: string) => boolean): boolean =>
  installState.test(path) || (toolCache(path) && wrote(path))

/** Why the workspace no longer has every input exactly as the passing run read it, or
 * undefined when it does. */
export function inputEvidenceMismatch(evidence: InputEvidence, fs: EvidenceFileSystem): string | undefined {
  if (evidence.lockfile) {
    const { path, sha256, packageManager } = evidence.lockfile
    if (!evidence.lockfile.filesCompared) return "recorded before installed files were compared"
    if (fs.kind(path) !== "file" || fs.sha256(path) !== sha256) return `lockfile ${path} changed`
    const current = fs.packageManager()
    if (current !== undefined && current !== packageManager) return `package manager ${current}, not ${packageManager}`
  }
  for (const [path, input] of Object.entries(evidence.inputs)) {
    if (path === ".." || path.startsWith("../") || path.startsWith("/")) return `outside the root: ${path}`
    const kind = fs.kind(path)
    switch (input.type) {
      case "missing":
        if (kind !== "missing") return `${path} exists`
        break
      case "file":
        if (kind === "missing") { if (!input.mayBeMissing) return `${path} is missing`; break }
        if (kind !== "file" || fs.sha256(path) !== input.sha256) return `${path} changed`
        break
      case "dir": {
        if (kind === "missing") { if (!input.mayBeMissing) return `${path} is missing`; break }
        if (kind !== "dir") return `${path} is not a directory`
        if (input.entries) {
          // Vite+ never lists .git in a traced directory (a worktree's .git is a file).
          // .effect-ci is Effect CI's own state (a host restores its cache there), not
          // project input. Files read under either are still compared one by one.
          const ignored = (entry: string) => entry === ".git" || (path === "." && entry === ".effect-ci")
            || (isInstalledDependency(path) && notInstalledFile(`${path}/${entry}`))
          const entries = fs.entries(path).filter(entry => !ignored(entry)).sort()
          const expected = [...input.entries].filter(entry => !ignored(entry)).sort()
          if (entries.join("\0") !== expected.join("\0")) {
            const added = entries.filter(entry => !expected.includes(entry))
            const removed = expected.filter(entry => !entries.includes(entry))
            return `${path} entries changed (+${added.join(",")} -${removed.join(",")})`
          }
        }
        break
      }
      default:
        return `${path} was recorded as something this version can't compare`
    }
  }
  // An older version recorded a hash of a value, or no names: neither counts.
  if (!Array.isArray(evidence.set) || Object.values(evidence.env).some(value => value !== null)) return "an older version recorded it"
  const known = new Set(evidence.set)
  for (const name of fs.set) if (!known.has(name) || name in evidence.env) return `env ${name} is set now, and wasn't when it passed`
  return undefined
}

export const canonical = (value: unknown): string => JSON.stringify(value, (_key, item) =>
  item && typeof item === "object" && !Array.isArray(item)
    ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))
    : item)

/** What a receipt is for: one check in one repository, keyed by what ran, never by commit. */
export interface ReceiptSubject {
  readonly repo: string
  readonly workflowId: string
  readonly stepId: string
  readonly task: string
  readonly command: string
  readonly scope: "inputs"
  /** A host's reuse namespace: the branch whose run signed it (see the host's check-receipts.ts). */
  readonly namespace?: string
  /** What the check ran in: its image, by content (the host's run-image.ts). Set by the host, never by the run. */
  readonly image?: string
}

export const receiptSubject = (request: CheckCacheRequest, repo: string): ReceiptSubject | undefined =>
  request.trace
    // `effect-ci run lint` runs the workflow as `walkthrough/lint`: the same check.
    ? { repo, workflowId: request.workflowId.split("/")[0]!, stepId: request.stepId, task: request.trace.task,
      command: request.command, scope: "inputs" }
    : undefined

/** What the host signs. The evidence itself is bound by its digest. */
export interface ReceiptClaim {
  readonly version: 1
  readonly subject: ReceiptSubject
  /** SHA-256 of `canonical(evidence)`. */
  readonly evidence: string
  /** The Access identity that submitted it: an email, or a service token's client ID. */
  readonly agent: string
  readonly issuedAt: string
}

export interface CheckReceipt {
  readonly claim: ReceiptClaim
  /** Ed25519 over `canonical(claim)`, base64url, by the host's receipt key. */
  readonly signature: string
  readonly evidence: InputEvidence
}

/** A receipt's check and evidence, after the host verified its own signature. */
export interface TrustedEvidence {
  readonly subject: Omit<ReceiptSubject, "repo">
  readonly evidence: InputEvidence
  readonly agent: string
  readonly issuedAt: string
}
