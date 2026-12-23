import assert from "node:assert/strict"
import { test } from "node:test"
import { RunSteps } from "@effect-ci/app/run-steps"
import { otlpOf, stillGoing } from "./otlp.ts"
import { localTimeline } from "./run-record.ts"
import { parseEvents, profileOf, renderProfile, renderTimeline, runIdOf, timelineOf, type RunEvent } from "./profile.ts"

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

test("a timeline shows the real calls of a push's runs, the Container's own in place of the step that waited for them, and what nothing covers", () => {
  const timeline = timelineOf([{ id: "landed", events: [
    { type: "workflow_queued", timestamp: at(21) },
    { type: "workflow_running", timestamp: at(22) },
  ] }, { id: "queue", events: [
    { type: "workflow_queued", timestamp: at(0) },
    { type: "workflow_running", timestamp: at(1) },
    { type: "step_started", timestamp: at(1), stepName: 'file:["test",1,"read"]-1' },
    { type: "step_completed", timestamp: at(11), stepName: 'file:["test",1,"read"]-1' },
    { type: "step_started", timestamp: at(11), stepName: 'command:["test",1]:launch-1' },
    { type: "step_completed", timestamp: at(11.2), stepName: 'command:["test",1]:launch-1',
      output: { exec: "pnpm install --frozen-lockfile", spans: [{ name: "git fetch", where: "exec", start: at(1), end: at(4) }, { name: "npm install --global pnpm", where: "exec", start: at(6), end: at(11.21) }] } },
    // The Container's clock is 10 ms ahead: its last part ends after the command began.
    { type: "wait_started", timestamp: at(11.2), stepName: 'command:["test",1]:result-1' },
    { type: "wait_completed", timestamp: at(20), stepName: 'command:["test",1]:result-1' },
  ] }])
  assert.deepEqual(timeline.rows.map(row => [row.runId, row.lane, row.where, row.name, row.startMs, row.endMs]), [
    ["queue", "run", "workflow", "workflow.create → started", 0, 1000],
    ["queue", "test", "exec", "git fetch", 1000, 4000],
    ["queue", "test", "workflow", "not covered", 4000, 6000],
    ["queue", "test", "exec", "npm install --global pnpm", 6000, 11210],
    ["queue", "test", "exec", "pnpm install --frozen-lockfile", 11200, 20000],
    ["landed", "run", "workflow", "not covered", 20000, 21000],
    ["landed", "run", "workflow", "workflow.create → started", 21000, 22000],
  ])
  assert.equal(timeline.uncoveredMs, 3000)
  const plain = renderTimeline(timeline)
  assert.match(plain, /^CI total: 22\.00 s, not covered: 3\.00 s$/m)
  assert.match(plain, / 8\.80 {2}test {2}exec {6}pnpm install --frozen-lockfile/)
  assert.ok(!plain.includes("\x1b"))
  assert.equal(renderTimeline(timeline, { colour: true }).replace(/\x1b\[[\d;]+m/g, ""), plain)
})

test("a check that ran Turborepo shows each of its tasks", () => {
  const events = [
    { type: "step_completed", timestamp: at(1), stepName: 'command:["turbo run build",1]:launch-1', output: { exec: "ci run build", spans: [] } },
    { type: "wait_started", timestamp: at(1), stepName: 'command:["turbo run build",1]:result-1' }, { type: "wait_completed", timestamp: at(9), stepName: 'command:["turbo run build",1]:result-1' },
    { type: "step_completed", timestamp: at(9), stepName: 'check:"turbo run build"-1', output: { check: "turbo run build", result: "failed",
      spans: [{ name: "$ tsc", where: "exec", start: at(2), end: at(5), task: { id: "core#build", result: "passed", of: 2 } }, { name: "$ tsc -b", where: "exec", start: at(5), end: at(6), task: { id: "web#build", result: "failed", of: 2 } }] } },
  ]
  assert.deepEqual(timelineOf([{ id: "x", events }]).rows.filter(row => row.inside).map(row => row.name), ["core#build  $ tsc", "web#build failed  $ tsc -b"])
})

test("an install that wasn't started, as the image had everything, is no install", () => {
  const events = (dependencies: string) => [
    { type: "step_completed", timestamp: at(1), stepName: 'command:["test",1]:launch-1', output: { exec: "ci run test", spans: [] } },
    { type: "wait_started", timestamp: at(1), stepName: 'command:["test",1]:result-1' }, { type: "wait_completed", timestamp: at(9), stepName: 'command:["test",1]:result-1' },
    { type: "step_completed", timestamp: at(9), stepName: 'check:"test"-1', output: { check: "test", result: "passed", dependencies,
      spans: [{ name: "pnpm install --frozen-lockfile", where: "exec", start: at(2), end: at(5), install: true }, { name: "container.exec", where: "exec", start: at(5), end: at(6) }] } },
  ]
  const names = (dependencies: string) => timelineOf([{ id: "x", events: events(dependencies) }]).rows.filter(row => row.where === "exec").map(row => row.name)
  assert.deepEqual(names("ready"), ["dependencies ready", "ci run test", "container.exec"])
  assert.deepEqual(names("installed"), ["pnpm install --frozen-lockfile", "ci run test", "container.exec"])
  // The check's own command is what came after it, in the same launch.
  const rows = timelineOf([{ id: "x", events: events("installed") }]).rows, row = (name: string) => rows.find(row => row.name === name)!
  assert.equal(row("ci run test").startMs, row("pnpm install --frozen-lockfile").endMs)
  assert.deepEqual(profileOf("x", events("installed")).phases.map(({ prepareS, runS }) => [prepareS, runS]), [[4, 4]])
  const seen = new RunSteps()
  for (const event of events("installed")) seen.saw("x", event)
  assert.deepEqual(seen.take().steps.map(({ start, own, end }) => [start, own, end]), [[at(1), at(5), at(9)]])
})

test("with the push's own times, 0 is the stored code: PUSH before it, CI after it, two totals; and a question that wasn't clear is its check's step", () => {
  const timeline = timelineOf([{ id: "branch", events: [
    { type: "workflow_queued", timestamp: at(1) }, { type: "workflow_running", timestamp: at(2) },
    { type: "step_started", timestamp: at(2), stepName: "approval:unclear:deploy:deploy-1" }, { type: "step_completed", timestamp: at(3), stepName: "approval:unclear:deploy:deploy-1" },
  ] }], { stored: at(0), calls: [
    { where: "mac", name: "git push: start", startMs: -2000, endMs: -1500 }, { where: "worker", name: "fetch git-receive-pack", startMs: -1000, endMs: 0 },
    { where: "worker", name: "startArtifactsBranchRun", startMs: 0, endMs: 900 }] }, 5000)
  assert.deepEqual([timeline.push?.totalMs, timeline.push?.uncoveredMs, timeline.totalMs, timeline.uncoveredMs], [2000, 500, 5000, 2100])
  assert.deepEqual(timeline.rows.map(row => [row.runId, row.lane, row.where, row.name, row.startMs, row.endMs]), [
    ["push", "host", "worker", "startArtifactsBranchRun", 0, 900],
    ["push", "host", "worker", "not covered", 3000, 5000],
    ["branch", "run", "workflow", "not covered", 900, 1000],
    ["branch", "run", "workflow", "workflow.create → started", 1000, 2000],
    ["branch", "deploy", "step.do", "approval:unclear", 2000, 3000],
  ])
  const plain = renderTimeline(timeline)
  assert.match(plain, /^PUSH total: 2\.00 s, not covered: 0\.50 s$/m)
  assert.match(plain, /^CI total: 5\.00 s, not covered: 2\.10 s$/m)
})

test("a command shows the script it runs, where that is, and the time of each command in it", () => {
  const script = { text: "rm -rf dist && tsc -b && vp build", file: "app/package.json" }, end = (at: number) => 1_000_000 + at
  const run = (id: string) => ({ id, events: [
    { type: "step_started", timestamp: end(0), stepName: 'command:["build",0]:launch-1' },
    { type: "step_completed", timestamp: end(10), stepName: 'command:["build",0]:launch-1', output: { exec: "ci run build" } },
    { type: "wait_started", timestamp: end(10), stepName: 'command:["build",0]:result' },
    { type: "wait_completed", timestamp: end(5000), stepName: 'command:["build",0]:result' },
    { type: "step_started", timestamp: end(5000), stepName: 'check:"build"' },
    { type: "step_completed", timestamp: end(5010), stepName: 'check:"build"', output: { spans: [{ name: "$ pnpm build", where: "exec", start: end(1000), end: end(4000),
      script: { ...script, parts: [{ name: "rm -rf dist" }, { name: "tsc -b", start: end(1500), end: end(2500) }, { name: "vp build", start: end(2500), end: end(4000) }] } }] } },
  ] })
  const text = renderTimeline(timelineOf([run("one")]))
  assert.match(text, /\$ pnpm build +█+\n +app\/package\.json: rm -rf dist && tsc -b && vp build\n +rm -rf dist\n +1\.50 +1\.00 +tsc -b +█+\n +2\.50 +1\.50 +vp build +█+\n/)
  // A part covers nothing of its own: the command's time counts once.
  assert.equal(localTimeline({ id: "r", totalMs: 100, calls: [{ step: "build", name: "$ pnpm build", startMs: 0, endMs: 60, script: { text: "a && b", parts: [{ name: "a", startMs: 0, endMs: 60 }] } }] }).uncoveredMs, 40)
})

test("a host's run that isn't over has no result in its trace, also between two checks", () => {
  const events = [{ type: "workflow_started", timestamp: 1000 }, { type: "step_started", stepName: "plan-1", timestamp: 1100 }, { type: "step_completed", stepName: "plan-1", timestamp: 1500 }]
  const root = (...more: ReadonlyArray<RunEvent>) => {
    const found = [{ id: "run-1", events: [...events, ...more] }], timeline = timelineOf(found)
    const span = otlpOf({ id: "run-1", ok: true, totalMs: timeline.totalMs, steps: [], calls: [], host: {} }, timeline, { began: 1000, name: "CI", going: stillGoing(found) }).resourceSpans[0]!.scopeSpans[0]!.spans[0]!
    return JSON.stringify(span)
  }
  assert.doesNotMatch(root(), /cicd\.pipeline\.result|"status"/)
  assert.match(root({ type: "workflow_completed", timestamp: 1600 }), /"cicd\.pipeline\.result","value":\{"stringValue":"success"\}.*"status":\{"code":1\}/)
})
