import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { beforeCheck, checkBudgets, parseBudgets, phasesOf, renderBudgets } from "./budgets.ts"
import type { RunEvent } from "./profile.ts"

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8")
const budgets = parseBudgets(read("../../../.agents/budgets.json"))
type Recorded = { run: string; endMs: number; steps: ReadonlyArray<readonly [string, number, number]> }
const recorded = (JSON.parse(read("./budget-runs.json")) as { runs: Record<string, Recorded> }).runs
const phases = (name: string, more: Recorded["steps"] = []) => {
  const { run, endMs, steps: own } = recorded[name]!
  const steps = [...own, ...more]
  const events: RunEvent[] = [{ type: "workflow_queued", timestamp: 0 },
    ...steps.flatMap(([stepName, start, end]) => [{ type: "step_started", timestamp: start, stepName }, { type: "step_completed", timestamp: end, stepName }]),
    { type: "workflow_completed", timestamp: endMs }]
  return phasesOf(run, events)
}

test("the budgets before a check's own command add up to under 5 s", () => {
  assert.ok(beforeCheck.reduce((total, phase) => total + budgets.phases[phase]!.budget, 0) < 5)
})

test("a run's phases have no gap: they add up to when its slowest check's own command started", () => {
  const run = phases("slow")
  assert.equal(run.check, "test 3 of 6")
  const own = recorded["slow"]!.steps.find(([name]) => name.startsWith('command:["test 3 of 6",3]:id'))![1] / 1000
  assert.ok(Math.abs(beforeCheck.reduce((total, phase) => total + run.seconds[phase]!, 0) - own) < 0.3, JSON.stringify(run.seconds))
})

test("the recorded slow push fails on its plan: the phase, its budget and the actual time; and the plan's Container", () => {
  const report = checkBudgets(budgets, [phases("slow")])
  assert.equal(report.ok, false)
  assert.deepEqual(report.failures, [
    `plan used a Container and should need none (${recorded["slow"]!.run})`,
    "plan took 5.3s, budget 0.5s, held at 1.0s (PERF-PLAN)",
  ])
  assert.match(renderBudgets(report), /^plan\s+5\.3s\s+0\.5s\s+1\.0s  ✗$/m)
})

test("the first recorded dogfood run (461 s) fails on every phase that has since improved", () => {
  const run = (JSON.parse(read("../../../apps/effect-ci/case-study/dogfood-9d1147c.json")) as { runs: Array<{ run: string; events: RunEvent[] }> }).runs[0]!
  const report = checkBudgets(budgets, [phasesOf(run.run, run.events)])
  assert.deepEqual(report.rows.filter(row => row.over).map(row => row.phase), ["plan", "checkout"])
})

test("recorded runs whose plan needed no Container pass", () => {
  for (const name of ["fast", "noPlanContainer", "noPlanContainer2", "landed"]) assert.deepEqual(checkBudgets(budgets, [phases(name)]).failures, [], name)
})

test("one cold checkout among three runs is noise; a plan's Container in one of three is not", () => {
  assert.deepEqual(checkBudgets(budgets, [phases("coldCheckout")]).rows.filter(row => row.over).map(row => row.phase), ["checkout", "install"])
  assert.equal(checkBudgets(budgets, [phases("noPlanContainer"), phases("coldCheckout"), phases("noPlanContainer2")]).ok, true)
  assert.deepEqual(checkBudgets(budgets, [phases("noPlanContainer"), phases("slow"), phases("noPlanContainer2")]).failures,
    [`plan used a Container and should need none (${recorded["slow"]!.run})`])
})

/** The recorded run as a host that times each start on its own records it: `seconds` of the first step. */
const timed = (name: string, starts: Readonly<Record<string, number>>) => phases(name, Object.entries(starts).map(([check, seconds]) => {
  const first = Math.min(...recorded[name]!.steps.filter(([step]) => step.startsWith(`file:["${check}"`)).map(([, start]) => start))
  return [`start:"${check}"-1`, first, first + seconds * 1000] as const
}))

test("a Container start over 2 s is cold, listed apart; its checkout isn't part of it and still counts", () => {
  const before = phases("slow")
  assert.ok(before.starts!.every(start => start.kind === "unknown"))
  assert.match(renderBudgets(checkBudgets(budgets, [before])), /timed with their checkout: unknown, counted in the budget/)
  const check = before.check!, whole = before.seconds["container start"]!

  // A fast start with a slow checkout is warm: the checkout phase takes the rest.
  const warm = timed("slow", { [check]: 0.2 })
  assert.equal(warm.starts!.find(start => start.check === check)!.kind, "warm")
  assert.equal(warm.seconds["container start"], 0.2)
  assert.ok(Math.abs(warm.seconds.checkout! - before.seconds.checkout! - (whole - 0.2)) < 0.15, JSON.stringify(warm.seconds))
  assert.ok(checkBudgets(budgets, [warm]).rows.find(row => row.phase === "checkout")!.over)

  const all = Object.fromEntries(before.starts!.map(start => [start.check, 0.2]))
  const report = checkBudgets(budgets, [timed("slow", { ...all, [check]: 9 })])
  assert.deepEqual(report.starts, { warm: before.starts!.length - 1, cold: 1, unknown: 0 })
  assert.deepEqual(report.cold, { count: 1, medianS: 9, worstS: 9 })
  assert.equal(report.rows.find(row => row.phase === "container start")!.actualS, 0.2)
  assert.match(renderBudgets(report), /^container start .*  warm$/m)
  assert.match(renderBudgets(report), /^cold starts .*: 1, median 9\.0s, worst 9\.0s$/m)
})

test("all starts cold: no container start to judge", () => {
  const report = checkBudgets(budgets, [timed("slow", Object.fromEntries(phases("slow").starts!.map(({ check }) => [check, 3])))])
  assert.equal(report.rows.some(row => row.phase === "container start"), false)
})

test("a step that waits for the checks to end isn't the slowest to start", () => {
  const { run, endMs, steps } = recorded["fast"]!
  const late = [['command:["deploy host",1]:id-1', endMs, endMs + 10], ['command:["deploy host",1]:result-1', endMs + 10, endMs + 9000]] as const
  assert.equal(phasesOf(run, [...steps, ...late].flatMap(([stepName, start, end]) =>
    [{ type: "step_started", timestamp: start, stepName }, { type: "step_completed", timestamp: end, stepName }])).check, "test 4 of 6")
})

test("a misspelled phase is refused, not ignored", () => {
  assert.throws(() => parseBudgets('{"phases":{"planing":{"budget":1}}}'), /unknown phase "planing"/)
})
