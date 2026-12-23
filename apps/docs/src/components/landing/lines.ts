// Terminal lines, timed and classified the same way everywhere (Term.astro). Icons: ▸ ran ·
// ⚡ cached by Vite+ · ↺ reused from a host-signed receipt · ✗ failed · ⏸ waits for a human.
// `at` is ms after the replay starts; `mark` highlights a line for good (the point of it).
export type Kind = "cmd" | "err" | "skip" | "ok" | "ask" | "dim" | "meta" | ""
// `on`: only shown while the window's question is open ("open"), or after that answer.
// `answers`: the prompt's y and n are buttons that answer it.
export type On = "open" | "yes" | "no"
export type Line = string | { text: string; at?: number; kind?: Kind; mark?: boolean; on?: On; answers?: boolean }
export const kind = (text: string): Kind =>
  /^\$ /.test(text) ? "cmd"
  : /✗|^× |Error|rejected|cancelled|Canceling|superseded/.test(text) ? "err"
  : /⚡|↺|keeps running|counts for/.test(text) ? "skip"
  : /✓|passed|→ /.test(text) ? "ok"
  : /^⏸|\[y\/N\]|\[y\/n/.test(text) ? "ask"
  : /^\s*$|^…$/.test(text) ? "dim"
  : ""
// A plain string is printed `step` ms after the line before (a command takes longer).
export const timed = (lines: ReadonlyArray<Line>, step = 240) => {
  let clock = 0
  return lines.map((line) => {
    const text = typeof line === "string" ? line : line.text
    const k = typeof line === "string" ? kind(text) : line.kind ?? kind(text)
    clock = typeof line === "string" ? clock + (k === "cmd" ? step * 2.5 : step) : line.at ?? clock + step
    return { text, at: Math.round(clock), kind: k, mark: typeof line === "string" ? false : !!line.mark,
      on: typeof line === "string" ? undefined : line.on, answers: typeof line === "string" ? false : !!line.answers }
  })
}
// Log-style stamp from the start: 0:04.56
export const stamp = (ms: number) => {
  const s = ms / 1000
  return `${Math.floor(s / 60)}:${(s % 60).toFixed(2).padStart(5, "0")}`
}
