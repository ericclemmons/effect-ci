// The merge queue section's one recording: three pushes to `main` at the same moment, one with
// a type error (effect-ci 0.1.303, 2026-12-22). Real seconds: the checks from the runs' own
// events, `lands` from the push that reported it.
/** One check of a stacked commit: what it is stacked on, and when it ran (ms). */
export type Check = { stack: string[]; start: number; end: number; result: "passed" | "failed" | "restacked" }
export type Push = { name: string; checks: Check[]; lands?: number; says: string }
/** How much faster than real the replay is. */
export const speed = 3
export const pushes: Push[] = [
  { name: "b", checks: [{ stack: ["b"], start: 0, end: 7250, result: "passed" }], lands: 9300, says: "✓ main → 715bb19" },
  { name: "bad", checks: [{ stack: ["b", "bad"], start: 1450, end: 6830, result: "failed" }], says: "✗ main was not updated" },
  { name: "a", checks: [
    { stack: ["b", "bad", "a"], start: 2770, end: 9100, result: "restacked" },
    { stack: ["b", "a"], start: 9110, end: 16690, result: "passed" },
  ], lands: 16850, says: "✓ main → 920fa84" },
]
/** The line the pusher of `bad` reads. */
export const refusal = "src/bad.ts(1,14): error TS2322: Type 'string' is not assignable to type 'number'."
export const span = 17500
