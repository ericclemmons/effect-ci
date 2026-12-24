// The GitHub section's recording: the job of the diff above, on two pushes to one pull request whose
// check is Effect CI (effect-ci-github-baseline, pull request 65, 2026-12-23, effect-ci 0.1.317).
// The lines are from its log, not from your `git push`; some are left out, also the reason, which
// was the host's own update. The replay isn't in real time.
import type { Line } from "./lines"
const says = (text: string, at: number, mark = false) => ({ text: `remote: effect-ci: ${text}`, at, mark })
export const red: Line[] = [
  { text: "$ npx effect-ci push", at: 0 },
  says("gh/pr-65 14a2b31", 700),
  says("  /workspace/repository/app/index.js:2", 1500),
  says("  export const broken = ;", 1500),
  says("  SyntaxError: Unexpected token ';'", 1500),
  says("✗ gh/pr-65 14a2b31: checks failed: lint, test, build", 2300, true),
]
export const green: Line[] = [
  { text: "$ npx effect-ci push", at: 3600 },
  says("gh/pr-65 9682f66", 4300),
  says("✓ build: ran, it didn't pass before, dependencies ready", 5100),
  says("✓ test: ran, it didn't pass before, dependencies ready", 5500),
  says("✓ lint: ran, it didn't pass before, dependencies ready", 5500),
  says("✓ gh/pr-65 9682f66: checks passed", 6100, true),
]
