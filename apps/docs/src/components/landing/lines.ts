// Terminal lines, timed and classified the same way everywhere. Icons: ▸ ran ·
// ⚡ cached by Vite+ · ↺ reused from a host-signed receipt · ✗ failed · ⏸ waits for a human.
export type Line = string | { text: string; at?: number }
export const kind = (text: string) =>
  /^\$ /.test(text) ? "cmd"
  : /✗|Error|rejected|cancelled|superseded/.test(text) ? "err"
  : /⚡|↺|keeps running|counts for/.test(text) ? "skip"
  : /✓|passed|→ /.test(text) ? "ok"
  : /^⏸|\? \[y/.test(text) ? "ask"
  : /^\s*$|^…$|^#/.test(text) ? "dim"
  : ""
// A plain string is printed `step` ms after the line before (a command takes longer).
export const timed = (lines: ReadonlyArray<Line>, step = 240) => {
  let clock = 0
  return lines.map((line) => {
    const text = typeof line === "string" ? line : line.text
    clock = typeof line === "string" ? clock + (kind(text) === "cmd" ? step * 2.5 : step) : line.at ?? clock + step
    return { text, at: Math.round(clock), kind: kind(text) }
  })
}
