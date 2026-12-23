// The merge queue section's one recording: three pushes to `main` at the same moment, the second
// with a type error (effect-ci 0.1.303, 2026-12-22). Real seconds: the checks from the runs' own
// events, landings from the push that reported them, the lines as each pusher read them.
import type { Line } from "./lines"
import type { Lane } from "./Timeline.astro"
/** How much faster than real the replay is. */
export const speed = 3
export const lanes: Lane[] = [
  { name: "1st push", tone: "effect", total: { at: 9.3, text: "✓" }, steps: [{ label: "on main", start: 0, end: 7.25 }] },
  { name: "2nd push", tone: "effect", total: { at: 10.54, text: "✗" }, steps: [{ label: "on main + 1st: type error", start: 1.45, end: 6.83, state: "cancelled" }] },
  { name: "3rd push", tone: "effect", total: { at: 16.85, text: "✓" }, steps: [
    { label: "on main + 1st + 2nd", start: 2.77, end: 9.1, state: "cancelled" },
    { label: "again, on main + 1st", start: 9.11, end: 16.69 },
  ] },
]
export const landed = [{ at: 9.3, label: "1st in" }, { at: 16.85, label: "3rd in" }]
export const max = 20
const says = (text: string, seconds: number, mark = false) => ({ text: text.startsWith("$") || text.startsWith(" !") ? text : `remote: effect-ci: ${text}`, at: seconds * 1000 / speed, mark })
export const bad: Line[] = [
  says("$ git push origin main", 0),
  says("queued for main: 1 ahead of 191728c", 1.1),
  says("rebased 191728c onto 715bb19 (the queue ahead) as b47af9d; checking it", 1.45),
  says("× build: failed (exit 2), src/ changed", 5.86),
  says("  src/bad.ts(1,14): error TS2322: Type 'string' is not assignable to type 'number'.", 5.86),
  says("✗ main was not updated: b47af9d did not pass", 10.54),
  says(" ! [remote rejected] main -> main (checks failed)", 10.54, true),
]
export const behind: Line[] = [
  says("$ git push origin main", 0),
  says("queued for main: 2 ahead of 396c44a", 1.1),
  says("rebased 396c44a onto b47af9d (the queue ahead) as 0ef2dfd; checking it", 2.77),
  says("b47af9d ahead did not land; checking 396c44a again without it", 9.1, true),
  says("rebased 396c44a onto 715bb19 (main) as 920fa84; checking it", 9.11),
  says("✓ lint: ran, src/ changed, dependencies ready", 13.93),
  says("✓ build: ran, src/ changed, dependencies ready", 16.29),
  says("✓ main → 920fa84 (0.3 s)", 16.85, true),
]
