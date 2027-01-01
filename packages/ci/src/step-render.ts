/**
 * How a run reads in a terminal, as it happens: one shared format for a local `ci run` and a
 * host run streamed back to `effect-ci push`.
 *
 *   on Node.js 24.20.0 · …       what the commands run on, before the first of them
 *   ▸ test  $ pnpm test          a header per command: the step and the command underneath it
 *     test │ ✓ src/a.test.ts     each output line, live, prefixed with its step
 *   ✓ test  1.6s                 a footer: the result and how long it took
 *   ⚡ lint  reused               a step reused from an earlier run
 *   × build  0.4s  failed        a failure
 *
 * Prefixed (the default) keeps concurrent steps apart line by line, live. Grouped streams one
 * step at a time and holds the others' lines until that step ends, like `vp run --log grouped`.
 * Orange marks what needs a look (a running header, a failure); the rest is gray. Never red or green.
 */

import { packageCacheEnvironment } from "./internal.ts"

export type StepRenderLayout = "prefixed" | "grouped"

export type StepRenderStatus = "planned" | "queued" | "running" | "complete" | "reused" | "verified" | "warning" | "failed" | "skipped"

export interface StepRenderer {
  /** A command starts: its header. */
  readonly command: (stepId: string, command: string, at?: number) => void
  /** What the next commands run on: Node.js, system, size. */
  readonly machine: (text: string) => void
  /** A chunk of a command's output, as it arrives. */
  readonly output: (stepId: string, stream: "stdout" | "stderr", text: string) => void
  /** All a step ran came from the tool's own cache: known at its end, just before its footer. */
  readonly fromCache: (stepId: string) => void
  /** A step's status changed: a final one prints its footer. */
  readonly status: (stepId: string, status: StepRenderStatus, at?: number) => void
  /**
   * An approval was answered: `✓ Ship it?  approved` or `× Ship it?  rejected`. A workflow-body
   * approval is its own step (`gate`): its line replaces that step's footer.
   */
  readonly approval: (stepId: string, title: string, decision: "approved" | "rejected", how: string | undefined, gate: boolean) => void
}

export interface StepRenderOptions {
  readonly write: (line: string, stream: "stdout" | "stderr") => void
  readonly color?: boolean
  readonly layout?: StepRenderLayout
  readonly now?: () => number
}

const orange = (text: string) => `\x1b[38;5;208m${text}\x1b[39m`
const gray = (text: string) => `\x1b[90m${text}\x1b[39m`
const bold = (text: string) => `\x1b[1m${text}\x1b[22m`

export const formatDuration = (ms: number): string =>
  ms < 60_000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.floor(ms / 60_000)}m${Math.round((ms % 60_000) / 1000)}s`

/** A host tells pnpm 10 and older where its downloads are in a variable (`packageCacheEnvironment`) that npm warns of. The project
 * can do nothing about it. One that sets it itself is told. */
const ownNpmWarning = (line: string): boolean => /^npm warn unknown env config "store-dir"/i.test(line)
  && (globalThis as { readonly process?: { readonly env: Readonly<Record<string, string | undefined>> } }).process?.env.npm_config_store_dir === packageCacheEnvironment.npm_config_store_dir

const final = new Set<StepRenderStatus>(["complete", "reused", "verified", "warning", "failed", "skipped"])

export const makeStepRenderer = (options: StepRenderOptions): StepRenderer => {
  const now = options.now ?? Date.now
  const paint = options.color ? { orange, gray, bold } : { orange: String, gray: String, bold: String }
  const grouped = options.layout === "grouped"
  const steps = new Map<string, { started?: number; shown: boolean; cached?: boolean; partial: { stdout: string; stderr: string } }>()
  // Grouped: the step that streams now, and the lines the others wait to print.
  let focus: string | undefined
  const done = new Set<string>()
  const gates = new Set<string>()
  let width = 0
  const held = new Map<string, Array<[string, "stdout" | "stderr"]>>()

  const state = (stepId: string) => {
    let step = steps.get(stepId)
    if (!step) steps.set(stepId, step = { shown: false, partial: { stdout: "", stderr: "" } })
    return step
  }
  const emit = (stepId: string, line: string, stream: "stdout" | "stderr" = "stdout") => {
    if (grouped) {
      focus ??= stepId
      if (focus !== stepId) {
        held.set(stepId, [...held.get(stepId) ?? [], [line, stream]])
        return
      }
    }
    options.write(line, stream)
  }
  const release = (stepId: string) => {
    if (!grouped || focus !== stepId) return
    focus = undefined
    // The next step that has waiting lines streams now: its lines so far, then live. One that
    // already ended prints whole, and the next after it takes over.
    for (const [next, lines] of held) {
      held.delete(next)
      for (const [line, stream] of lines) options.write(line, stream)
      if (!done.has(next)) { focus = next; return }
    }
  }
  const line = (stepId: string, text: string, stream: "stdout" | "stderr") => {
    // Blank padding lines carry nothing once every line names its step.
    const shown = text.replace(/\s+$/, "")
    // eslint-disable-next-line no-control-regex
    const plain = shown.replace(/\x1b\[[0-9;]*m/g, "")
    if (plain === "" || ownNpmWarning(plain)) return
    // The gutter lines up across steps: padded to the longest step name so far.
    width = Math.max(width, stepId.length)
    emit(stepId, `  ${paint.gray(`${stepId.padEnd(width)} │`)} ${shown}`, stream)
  }

  const flush = (stepId: string) => {
    const step = state(stepId)
    for (const stream of ["stdout", "stderr"] as const) {
      if (step.partial[stream]) line(stepId, step.partial[stream], stream)
      step.partial[stream] = ""
    }
  }

  return {
    command: (stepId, command, at = now()) => {
      const step = state(stepId)
      step.started ??= at
      step.shown = true
      width = Math.max(width, stepId.length)
      flush(stepId)
      // A workflow-body command is its own step, named by the command: say it once.
      emit(stepId, `${paint.orange("▸")} ${paint.bold(stepId)}${command === stepId ? "" : `  ${paint.gray(`$ ${command}`)}`}`)
    },
    machine: text => options.write(paint.gray(`on ${text}`), "stdout"),
    output: (stepId, stream, text) => {
      const step = state(stepId)
      step.shown = true
      const parts = (step.partial[stream] + text).split("\n")
      step.partial[stream] = parts.pop()!
      for (const part of parts) line(stepId, part, stream)
    },
    fromCache: stepId => { state(stepId).cached = true },
    status: (stepId, status, at = now()) => {
      const step = state(stepId)
      if (status === "running") { step.started ??= at; return }
      if (!final.has(status)) return
      if (gates.has(stepId)) { steps.delete(stepId); return }
      flush(stepId)
      const took = step.started === undefined ? "" : `  ${paint.gray(formatDuration(Math.max(0, at - step.started)))}`
      // Quiet unless it showed something, or its result is news: reused, failed, a warning.
      if (status === "reused" || status === "verified" || status === "complete" && step.cached) emit(stepId, `${paint.gray("⚡")} ${stepId}  ${paint.gray("reused")}`)
      else if (status === "failed") emit(stepId, `${paint.orange("×")} ${paint.bold(stepId)}${took}  ${paint.orange("failed")}`)
      else if (status === "warning") emit(stepId, `${paint.orange("⚠")} ${stepId}${took}  ${paint.orange("failed (optional)")}`)
      else if (status === "skipped") { if (step.shown) emit(stepId, `${paint.gray("–")} ${stepId}  ${paint.gray("skipped")}`) }
      else if (step.shown) emit(stepId, `${paint.gray("✓")} ${stepId}${took}`)
      steps.delete(stepId)
      if (grouped && focus !== stepId) done.add(stepId)
      release(stepId)
    },
    approval: (stepId, title, decision, how, gate) => {
      if (gate) gates.add(stepId)
      // How it was answered: `via EFFECT_CI_APPROVAL_SHIP_IT`, or `by` the person who tapped.
      const by = how ? ` ${how}` : ""
      options.write(decision === "approved"
        ? `${paint.gray("✓")} ${title}  ${paint.gray(`approved${by}`)}`
        : `${paint.orange("×")} ${paint.bold(title)}  ${paint.orange("rejected")}${paint.gray(by)}`, "stdout")
    },
  }
}

/** Each step's wall time, from its first command to its result: for JSON and the plan. */
export const makeStepTimings = (now: () => number = Date.now) => {
  const started = new Map<string, number>()
  const durations = new Map<string, number>()
  return {
    durations,
    status: (stepId: string, status: StepRenderStatus, at = now()) => {
      if (status === "running") { if (!started.has(stepId)) started.set(stepId, at); return }
      if (!final.has(status)) return
      const start = started.get(stepId)
      if (start !== undefined) durations.set(stepId, Math.max(0, at - start))
    },
  }
}
