import assert from "node:assert/strict"
import { test } from "node:test"
import { parseEvents, profileOf, renderProfile, runIdOf } from "./profile.ts"

// A host run's shape: checkout, the plan's two commands, then a check whose first
// command prepares its Container and whose last is its own.
const at = (s: number) => 1_000_000 + s * 1000
const events = (scale: number) => [
  { type: "step_started", timestamp: at(0), stepName: "checkout-1" },
  { type: "step_completed", timestamp: at(7), stepName: "checkout-1" },
  { type: "step_completed", timestamp: at(7.1), stepName: "checkout:commit-1" },
  { type: "wait_started", timestamp: at(8), stepName: 'command:["project workflow",1]:result-1' },
  { type: "wait_completed", timestamp: at(26), stepName: 'command:["project workflow",1]:result-1' },
  { type: "wait_completed", timestamp: at(28), stepName: 'command:["project workflow",2]:result-1' },
  { type: "step_started", timestamp: at(30), stepName: 'command:["test",1]:id-1' },
  { type: "wait_completed", timestamp: at(48), stepName: 'command:["test",1]:result-1' },
  { type: "wait_started", timestamp: at(48.5), stepName: 'command:["test",2]:result-1' },
  { type: "wait_completed", timestamp: at(48.5 + 100 * scale), stepName: 'command:["test",2]:result-1' },
  { type: "step_completed", timestamp: at(49 + 100 * scale), stepName: 'file:["test",2,"read"]-1' },
]

test("a run's profile splits each check into its preparation and its own command", () => {
  const profile = profileOf("run-1", parseEvents(events(1).map(event => JSON.stringify(event)).join("\n") + "\nnot json\n"))
  assert.deepEqual(profile, {
    runId: "run-1", totalS: 149,
    phases: [
      { name: "checkout", startS: 0, prepareS: 0, runS: 7.1, endS: 7.1 },
      { name: "plan", startS: 8, prepareS: 0, runS: 20, endS: 28 },
      { name: "test", startS: 30, prepareS: 18.5, runS: 100, endS: 148.5 },
    ],
  })
  assert.match(renderProfile(profile), /^test\s+30\.0s\s+18\.5s\s+100\.0s\s+148\.5s$/m)
})

test("two runs compare before → after", () => {
  const table = renderProfile(profileOf("before", events(1)), profileOf("after", events(0.5)))
  assert.match(table, /^test .* 100\.0s\s+50\.0s\s+-50\.0s/m)
  assert.match(table, /^plan .*=/m)
})

test("a run is its id or its URL", () => {
  assert.equal(runIdOf("https://host.example/runs/artifacts-x-1?tab=1"), "artifacts-x-1")
  assert.equal(runIdOf("artifacts-x-1"), "artifacts-x-1")
})
