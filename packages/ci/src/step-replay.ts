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
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs"
import { dirname, isAbsolute, join, relative, resolve } from "node:path"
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
  readonly version: 1
  readonly files: Readonly<Record<string, string | null>>
  readonly dirs: Readonly<Record<string, string | null>>
  readonly outputs: Readonly<Record<string, string>>
  readonly folders: ReadonlyArray<string>
  readonly output: ReadonlyArray<{ readonly stdout: string; readonly stderr: string }>
  readonly value: StoredValue
}

/** What a step returned: nothing, JSON, or a local workspace relative to the cache root. */
export type StoredValue =
  | { readonly kind: "undefined" }
  | { readonly kind: "json"; readonly json: unknown }
  | { readonly kind: "workspace"; readonly path: string }

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex")

/**
 * A step's key: its id and source, the workflow's module graph and the keyed variables. Undefined
 * when a credential is set without the account it acts for, so no step replays or records.
 */
export const stepKey = (stepId: string, source: string, modules: string, env: NodeJS.ProcessEnv): string | undefined =>
  Trace.accountKnown(env)
    ? sha256(JSON.stringify({ stepId, source, modules, env: Trace.keyedVariables(env), platform: `${process.platform}-${process.arch}` }))
    : undefined

/** The record of a step's segment: 0 before its first approval, n after its nth. */
export const segmentKey = (key: string, segment: number): string => segment === 0 ? key : sha256(`${key}#${segment}`)

const specifiers = /(?:^|[\s;])(?:import|export)\s[^'"`;]*?from\s*["']([^"']+)["']|(?:^|[\s;])import\s*["']([^"']+)["']|import\(\s*["']([^"']+)["']\s*\)/g
const extensions = ["", ".ts", ".tsx", ".mts", ".cts", ".js", ".mjs", ".cjs", "/index.ts", "/index.js"]

/**
 * The digest of a workflow file and every local file it imports, transitively. Package imports are
 * not followed. A local import that doesn't resolve counts as missing.
 */
export const moduleGraph = (entry: string, root: string): string => {
  const files = new Map<string, string | null>()
  const visit = (path: string) => {
    const key = relative(root, path)
    if (files.has(key)) return
    let text: string
    try {
      text = readFileSync(path, "utf8")
    } catch {
      files.set(key, null)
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
  return sha256(JSON.stringify([...files].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)))
}

/**
 * The inputs and outputs of a step's commands, or undefined when the step can't be replayed:
 * it ran no command, or one of them wasn't cached or ran under another root.
 */
export const combine = (root: string, commands: ReadonlyArray<StepCommand>) => {
  if (commands.length === 0) return undefined
  const files: Record<string, string | null> = {}
  const dirs: Record<string, string | null> = {}
  const outputs: Record<string, string> = {}
  const folders = new Set<string>()
  const written = (path: string) => path in outputs || folders.has(path) || [...folders].some(folder => path.startsWith(`${folder}/`))
  for (const { record, root: commandRoot } of commands) {
    if (!record || record.untraceable || commandRoot !== root) return undefined
    for (const [path, digest] of Object.entries(record.files)) if (!(path in files) && !written(path)) files[path] = digest
    for (const [path, digest] of Object.entries(record.dirs)) if (!(path in dirs) && !written(path)) dirs[path] = digest
    Object.assign(outputs, record.outputs)
    for (const folder of record.folders ?? []) folders.add(folder)
  }
  return { files, dirs, outputs, folders: [...folders], output: commands.map(({ stdout, stderr }) => ({ stdout, stderr })) }
}

const stepsDirectory = (root: string) => join(root, ".effect-ci", "cache", "steps")

export const readStep = (root: string, key: string): StepRecord | undefined => {
  try {
    const record = JSON.parse(readFileSync(join(stepsDirectory(root), `${key}.json`), "utf8")) as StepRecord
    return record.version === 1 ? record : undefined
  } catch {
    return undefined
  }
}

export const writeStep = (root: string, key: string, record: StepRecord): void => {
  Trace.ensureCacheDirectory(root)
  mkdirSync(stepsDirectory(root), { recursive: true })
  const path = join(stepsDirectory(root), `${key}.json`)
  writeFileSync(`${path}.tmp`, JSON.stringify(record))
  renameSync(`${path}.tmp`, path)
}

/** What identifies one approval request: see ApprovalReplayRequest in index.ts. */
export interface ApprovalIdentity {
  readonly requestId: string
  readonly digest: string
  readonly source?: string | undefined
}

/**
 * Remembers approvals under the cache root, keyed like a step: the request's id and digest, the
 * asking step's source, the workflow's module graph and the keyed variables. Only an approval is
 * ever written. With a credential set and no account, nothing is read or written.
 */
export const approvalStore = (root: string, workflowFile: string) => {
  const directory = join(root, ".effect-ci", "cache", "approvals")
  const key = (request: ApprovalIdentity) => Trace.accountKnown(process.env)
    ? sha256(JSON.stringify({
      requestId: request.requestId, digest: request.digest, source: request.source ?? null,
      modules: moduleGraph(workflowFile, root), env: Trace.keyedVariables(process.env), platform: `${process.platform}-${process.arch}`,
    }))
    : undefined
  return {
    lookup: (request: ApprovalIdentity): { readonly decision: "approved"; readonly actor?: string } | undefined => {
      const name = key(request)
      if (!name) return undefined
      try {
        const stored = JSON.parse(readFileSync(join(directory, `${name}.json`), "utf8")) as { decision?: string; actor?: string }
        return stored.decision === "approved" ? { decision: "approved", ...(stored.actor ? { actor: stored.actor } : {}) } : undefined
      } catch {
        return undefined
      }
    },
    record: (request: ApprovalIdentity, result: { readonly decision: string; readonly actor?: string | undefined }): void => {
      const name = key(request)
      if (!name || result.decision !== "approved") return
      Trace.ensureCacheDirectory(root)
      mkdirSync(directory, { recursive: true })
      const path = join(directory, `${name}.json`)
      writeFileSync(`${path}.tmp`, JSON.stringify({ decision: "approved", ...(result.actor ? { actor: result.actor } : {}) }))
      renameSync(`${path}.tmp`, path)
    },
  }
}
