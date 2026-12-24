// The merge queue section's one recording: three pushes to `main`, one second apart, the second with a type error
// (src/data/merge-queue.json: effect-ci after 0.1.328 on a local host, 2026-12-23). The lines are the pushers' own, in their order;
// some are left out, and the pauses between them are shortened: it isn't in real time.
import data from "../../data/merge-queue.json"
import type { Line } from "./lines"
/** `a`, `b`, `c`: when each is pushed. */
export const at = { a: 500, b: 1300, c: 2100, ok: 5400, landed: 7600, failed: 6800, refused: 8700, again: 9400, passed: 13200, last: 14000, end: 15200 }
const push = (branch: string, from: number, lines: [starts: string, at: number, mark?: boolean][]): Line[] => {
  const { run, lines: said } = data.pushes.find(push => push.branch === branch)!
  return [{ text: `$ ${run}`, at: from, kind: "cmd" }, ...lines.map(([starts, at, mark = false]): Line => {
    const line = said.find(({ text }) => text.replace("remote: effect-ci: ", "").startsWith(starts))
    if (!line) throw new Error(`src/data/merge-queue.json has no line "${starts}" in ${branch}`)
    // How long it took, and the run's address, say nothing here.
    return { text: line.text.replace(/ \([\d.]+ s\)$/, "").replace(/ \(https:.*\)\)$/, ")"), at, mark, t: starts.startsWith("✓") || starts.startsWith("×") ? line.at / 1000 : undefined }
  })]
}
export const agents = [
  { name: "Agent A", branch: "feature-a", lines: push("feature-a", at.a, [["queued", at.a + 700], ["checking", at.a + 700], ["✓ lint", 4600], ["✓ typecheck", at.ok], ["✓ main → ", at.landed, true], ["   9f14d72", at.landed + 300]]) },
  { name: "Agent B", branch: "feature-b", lines: push("feature-b", at.b, [["queued", at.b + 700], ["rebased", at.b + 700], ["× typecheck", at.failed], ["  src/version.ts", at.failed], ["✗ main was not", at.refused], [" ! [remote", at.refused, true]]) },
  { name: "Agent C", branch: "feature-c", lines: push("feature-c", at.c, [["queued", at.c + 700], ["rebased 772db83 onto 1abd133", at.c + 700], ["1abd133 ahead", at.again, true], ["rebased 772db83 onto 2834bbe", at.again], ["✓ typecheck", 12100], ["✓ lint", at.passed], ["✓ main → ", at.last, true], ["   9f14d72", at.last + 300]]) },
]
