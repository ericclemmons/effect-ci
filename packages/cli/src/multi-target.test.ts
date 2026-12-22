import assert from "node:assert/strict"
import test from "node:test"
import * as CI from "@effect-ci/ci"
import * as Effect from "effect/Effect"
import { main } from "./index.ts"

const capture = async (run: () => Promise<number>) => {
  const lines: string[] = []
  const old = process.stdout.write
  process.stdout.write = ((line: string | Uint8Array, ...rest: unknown[]) => {
    // node:test reports through stdout in binary frames; let those through.
    if (typeof line !== "string") return (old as (...args: unknown[]) => boolean).call(process.stdout, line, ...rest)
    lines.push(line)
    return true
  }) as typeof process.stdout.write
  try { return { code: await run(), output: JSON.parse(lines.join("")) } }
  finally { process.stdout.write = old }
}

test("multiple selected goals fan out, share prerequisites once, and do not invoke the default", { timeout: 5000 }, async () => {
  const calls: string[] = []
  let release!: () => void
  const both = new Promise<void>(resolve => { release = resolve })
  const setup = CI.step<void>("setup", () => Effect.sync(() => { calls.push("setup") }))
  const goal = (name: string) => CI.step<void>(name, function* () {
    yield* setup
    return yield* Effect.promise(async () => {
      calls.push(name)
      if (calls.includes("test") && calls.includes("build")) release()
      await both
    })
  })
  const program = {
    workflow: CI.workflow("project", () => Effect.die("default must not run")),
    steps: { test: goal("test"), build: goal("build") },
  }
  const result = await capture(() => main(program, ["run", "test", "build", "test", "--format=json"]))
  assert.equal(result.code, 0)
  assert.deepEqual(result.output.targets, ["test", "build"])
  assert.equal(result.output.workflow, "project/test+build")
  assert.deepEqual([...calls].sort(), ["build", "setup", "test"])
  for (const id of ["test", "build"]) {
    assert.deepEqual(result.output.plan.nodes.find((n: CI.PlanNode) => n.id === id).dependencies, ["setup"])
  }
})

test("all targets are validated before execution; list and excessive selections reject", async () => {
  let called = false
  const known = CI.step<void>("known", () => Effect.sync(() => { called = true }))
  const program = { workflow: CI.workflow("project", known), steps: { known } }
  for (const args of [["run", "known", "missing"], ["list", "known"], ["run", ...Array(33).fill("known")]]) {
    const result = await capture(() => main(program, [...args, "--format=json"]))
    assert.equal(result.code, 2)
    assert.equal(result.output.ok, false)
    assert.equal(called, false)
  }
})

test("multi-target output lists the selection, while single-target output stays compatible", async () => {
  const action = (name: string) => CI.step<void>(name, () => Effect.void)
  const program = {
    workflow: CI.workflow("project", () => Effect.void),
    steps: { test: action("test"), build: action("build") },
  }
  for (const command of ["run", "plan"]) {
    const result = await capture(() => main(program, [command, "test", "build", "--format=json"]))
    assert.equal(result.code, 0)
    assert.deepEqual(result.output.targets, ["test", "build"])
    assert.equal(result.output.target, undefined)
  }
  const single = await capture(() => main(program, ["plan", "test", "--format=json"]))
  assert.equal(single.output.target, "test")
  assert.equal(single.output.targets, undefined)
})

test("--step runs exactly the workflow's own step, exported or not, without its gate or its CI.optional", async () => {
  const ran: string[] = []
  const step = (id: string, needs: ReadonlyArray<Effect.Effect<unknown, unknown, any>> = [], fails = false) => CI.step<void>(id, function* () {
    for (const need of needs) yield* need
    ran.push(id)
    if (fails) yield* Effect.fail(new Error("broken"))
  })
  const build = step("build"), tests = step("unit tests", [build]), flaky = step("flaky", [], true)
  const program = {
    workflow: CI.workflow("project", function* () {
      yield* CI.optional(flaky)
      yield* tests.pipe(CI.when(CI.Condition.event("Schedule")))
      yield* step("made here")
    }),
    steps: {},
  }
  const run = async (...args: string[]) => {
    ran.length = 0
    return { ...await capture(() => main(program, [...args, "--format=json"])), ran: [...ran] }
  }
  const one = await run("run", "--step=unit tests")
  assert.deepEqual([one.code, one.ran], [0, ["build", "unit tests"]])
  const failed = await run("run", "--step", "flaky")
  assert.deepEqual([failed.code !== 0, failed.output.ok, failed.ran], [true, false, ["flaky"]])
  const missing = await run("run", "--step=missing")
  assert.deepEqual([missing.code, missing.output.error.code], [2, "CI_UNKNOWN_TARGET"])
  // A step made during the run may hold what an earlier step returned: alone, it would get something else.
  const inline = await run("run", "--step=made here")
  assert.deepEqual([inline.code, inline.output.error.code], [2, "CI_USAGE_ERROR"])
  for (const args of [["plan", "--step=build"], ["run", "--step="]]) assert.equal((await run(...args)).code, 2)
  // Another step with the same id never stands in for the one the workflow uses.
  step("unit tests", [], true)
  const own = await run("run", "--step=unit tests")
  assert.deepEqual([own.code, own.ran.slice(-2)], [0, ["build", "unit tests"]])
})
