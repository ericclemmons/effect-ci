// Terminal lines, timed and classified the same way everywhere (Term.astro). Icons: ▸ ran ·
// ⚡ reused · ✗ failed · ⏸ waits for a human.
// `at` is ms after the replay starts; `mark` highlights a line for good (the point of it).
export type Kind = "cmd" | "err" | "skip" | "ok" | "ask" | "dim" | "meta" | ""
// `on`: only shown while the window's question is open ("open"), or after that answer.
// `answers`: the prompt's y and n are buttons that answer it.
export type On = "open" | "yes" | "no"
export type Line = string | { text: string; at?: number; /** The run's own elapsed seconds, as recorded: shown on the left (review 12). */ t?: number; /** Its words on a phone, on one line. */ short?: string; kind?: Kind; mark?: boolean; on?: On; answers?: boolean; /** When the pointer presses y (ms). */ press?: number }
export const kind = (text: string): Kind =>
  /^\$ /.test(text) ? "cmd"
  : /✗|^× |Error|rejected|cancelled|Canceling|superseded/.test(text) ? "err"
  : /⚡|↺|keeps running|counts for/.test(text) ? "skip"
  : /✓|passed|→ /.test(text) ? "ok"
  : /^⏸|\[y\/N\]|\[y\/n/.test(text) ? "ask"
  : /^\s*$|^…$/.test(text) ? "dim"
  : ""
// A plain string is printed `step` ms after the line before (a command takes longer); the first is there at once.
export const timed = (lines: ReadonlyArray<Line>, step = 240) => {
  let clock = 0
  return lines.map((line, i) => {
    const text = typeof line === "string" ? line : line.text
    const k = typeof line === "string" ? kind(text) : line.kind ?? kind(text)
    clock = typeof line === "string" ? !i ? 0 : clock + (k === "cmd" ? step * 2.5 : step) : line.at ?? clock + step
    return { text, t: typeof line === "string" ? undefined : line.t, short: typeof line === "string" ? undefined : line.short, at: Math.round(clock), kind: k, mark: typeof line === "string" ? false : !!line.mark,
      on: typeof line === "string" ? undefined : line.on, answers: typeof line === "string" ? false : !!line.answers, press: typeof line === "string" ? undefined : line.press }
  })
}
/** How long a step took, one way in every plan: 1.4s, under a tenth of a second 36ms. */
export const spent = (s: number) => s >= .1 ? `${s.toFixed(1)}s` : s < .001 ? "<1ms" : `${Math.round(s * 1000)}ms`
/** The run's own elapsed time: 0:04.5 */
export const elapsed = (s: number) => `${Math.floor(Math.round(s * 10) / 600)}:${(Math.round(s * 10) % 600 / 10).toFixed(1).padStart(4, "0")}`
// Log-style stamp from the start: 0:04.56
export const stamp = (ms: number) => {
  const s = ms / 1000
  return `${Math.floor(s / 60)}:${(s % 60).toFixed(2).padStart(5, "0")}`
}
