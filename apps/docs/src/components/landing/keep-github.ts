// The GitHub section's recording: one pull request on GitHub whose required check is Effect CI
// (effect-ci-github-baseline, pull request 64, 2026-12-23, effect-ci 0.1.309). The lines are its
// Actions jobs' and gh's, some left out; the replay isn't in real time. It was a rebase merge.
import type { Line } from "./lines"
const says = (text: string, at: number, mark = false) => ({ text: `remote: effect-ci: ${text}`, at, mark })
/** What the job in the diff above runs: these lines are in its log, not in your `git push`. */
const job = "$ npx --yes effect-ci@0.1.309 push --format=text"
export const pullRequest: Line[] = [
  { text: `${job} --force`, at: 0 },
  says("× test: failed (exit 1), app/index.js changed", 1100),
  says("  SyntaxError: Unexpected token ';'", 1100),
  says("✗ gh/pr-64 cde23a8: checks failed: test, lint, build", 1700),
  { text: "", at: 2800 },
  { text: "$ gh pr merge 64", at: 2900 },
  { text: "Pull request … is not mergeable: the base branch policy prohibits the merge.", at: 3700, kind: "err", mark: true },
  { text: "", at: 5000 },
  { text: `${job} --force`, at: 5200 },
  says("✓ test: ran, it didn't pass before, dependencies ready", 6300),
  says("✓ gh/pr-64 6febf11: checks passed", 6800, true),
]
export const merged: Line[] = [
  { text: "$ gh pr merge 64", at: 8000 },
  { text: "", at: 8300 },
  { text: job, at: 8400 },
  says("queued for main: first in line", 8900),
  says("checking 0cb9f53 on main (fcfe45a)", 9100),
  says("✓ 0cb9f53: already passed on gh/pr-64 (2.1 s)", 9700, true),
  says("✓ main → 0cb9f53 (0.7 s)", 10200),
]
