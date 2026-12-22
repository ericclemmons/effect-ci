import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import test from "node:test"
import { setupSpans, timedSetup } from "./setup-times.ts"

// GNU `date`, for a Mac: each call is a second after the last.
const date = `echo 1700000000 > "$CLOCK"; date() { now=$(( $(cat "$CLOCK") + 1 )); echo "$now" > "$CLOCK"; echo "\${1#+}" | sed "s/%s%3N/\${now}000/"; }`
const run = (script: string, clock: string) => execFileSync("bash", ["-euc", `${date}\n${script}`], { encoding: "utf8", env: { ...process.env, CLOCK: clock } })

test("each setup item gets its own time, whatever the items print", () => {
  const clock = `${process.env.TMPDIR ?? "/tmp"}/effect-ci-setup-clock-${process.pid}`
  const stdout = run(timedSetup([["git", "echo token=SECRET"], ["ci command", "echo 'effect-ci-setup nonsense'"], ["pnpm", "true"]]), clock)
  assert.deepEqual(setupSpans(stdout, 10_000), [
    { name: "setup: git", start: 7_000, end: 8_000 },
    { name: "setup: ci command", start: 8_000, end: 9_000 },
    { name: "setup: pnpm", start: 9_000, end: 10_000 },
  ])
  // An image whose `date` has no milliseconds, or a setup that failed halfway: no times, and no guess.
  assert.deepEqual(setupSpans("effect-ci-setup 17 git\n", 10_000), [])
})
