// The merge queue section's one recording: three pushes to `main` at the same moment, the second
// with a type error (effect-ci 0.1.303, 2026-12-22). Real seconds: the checks from the runs' own
// events, landings from the push that reported them, the lines as each pusher read them.
import type { Line } from "./lines"
/** The replay runs at the run's own speed: slow enough to read. */
export const speed = 1
/** Real seconds after the first push. */
export const times = {
  first: { checked: 7.25, landed: 9.3 }, second: { queued: 1.45, failed: 6.83 },
  dropped: 9.1, third: { queued: 2.77, checked: 16.69, landed: 16.85 },
}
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
