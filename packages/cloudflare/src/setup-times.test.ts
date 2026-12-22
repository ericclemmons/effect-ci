import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import test from "node:test"
import { machineFacts, machineScript } from "./machine-facts.ts"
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

test("a machine says what it is, and only that", () => {
  const said = (location: string, model: string) => machineFacts(`effect-ci-machine 23 4 ${location} ${model}\n`, "standard-4", "the prepared copy")
  assert.deepEqual(said("ord07", "AMD EPYC 9655 96-Core Processor"), { cpus: 4, cpuMs: 23, model: "AMD EPYC 9655 96-Core Processor", location: "ord07", size: "standard-4", from: "the prepared copy" })
  assert.deepEqual(said("?", ""), { cpus: 4, cpuMs: 23, size: "standard-4", from: "the prepared copy" })
  assert.deepEqual(said("10.0.0.1", "https://user:SECRET@host/"), { cpus: 4, cpuMs: 23, size: "standard-4", from: "the prepared copy" }, "an image can't put anything else there")
  assert.equal(machineFacts("", "standard-4", "the prepared copy"), undefined)
  const clock = `${process.env.TMPDIR ?? "/tmp"}/effect-ci-machine-clock-${process.pid}`
  assert.equal(machineFacts(run(`nproc() { echo 4; }\nCLOUDFLARE_LOCATION=ord07\n${machineScript} 2>/dev/null`, clock), "standard-4", "the prepared copy")?.location, "ord07")
})
