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
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { join } from "node:path"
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
  readonly approval?: { readonly title: string; readonly summary: string }
}

/** What a step returned: nothing, JSON, or a local workspace relative to the cache root. */
export type StoredValue =
  | { readonly kind: "undefined" }
  | { readonly kind: "json"; readonly json: unknown }
  | { readonly kind: "workspace"; readonly path: string }

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex")

export const stepKey = (stepId: string, source: string, env: NodeJS.ProcessEnv): string =>
  sha256(JSON.stringify({ stepId, source, env: Trace.keyedVariables(env), platform: `${process.platform}-${process.arch}` }))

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
