// The merge queue section's one recording: three pushes to `main` at the same time, one
// with a type error. Everything in `gap` below is still to be filled from the
// recorded run on a host; until then the bars only show the order, not a measured time.
/** One check of a stacked commit: what it is stacked on, and when it ran (ms). */
export type Check = { stack: string[]; start: number; end: number; result: "passed" | "failed" | "restacked" }
export type Push = { name: string; checks: Check[]; lands?: number; says: string }
export const recorded = false
export const gap = "▒▒▒"
export const pushes: Push[] = [
  { name: "a", checks: [{ stack: ["a"], start: 300, end: 3000, result: "passed" }], lands: 3000, says: `✓ main → ${gap}` },
  { name: "bad", checks: [{ stack: ["a", "bad"], start: 500, end: 3400, result: "failed" }], says: `✗ main was not updated` },
  { name: "b", checks: [
    { stack: ["a", "bad", "b"], start: 700, end: 3400, result: "restacked" },
    { stack: ["a", "b"], start: 3700, end: 6200, result: "passed" },
  ], lands: 6200, says: `✓ main → ${gap}` },
]
/** The line the pusher of `bad` reads. */
export const refusal = `src/bad.ts${gap}: error TS2322: ${gap}`
export const span = 6600
