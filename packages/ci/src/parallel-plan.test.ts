import assert from "node:assert/strict"
import test from "node:test"
import * as CI from "./index.ts"

test("sequential yields add no dependency between independent actions", async () => {
  const install = CI.step<void>("install", function* () {})
  const lint = CI.step("lint", function* () {
    yield* install
    
  })
  const build = CI.step<string>("build", function* () {
    yield* install
    return "output"
  })
  const deploy = CI.step<void>("deploy", function* () {
    yield* build
    
  })
  const workflow = CI.workflow("parallel-read", function* () {
    yield* lint
    yield* build
    assert.equal(yield* build, "output")
    return yield* deploy
  })
  const dependencies = async (mode: "plan" | "execute") => Object.fromEntries((await CI.runPromise(workflow, { mode, output: "silent" }))
    .plan.nodes.map(node => [node.id, [...node.dependencies].sort()]))
  for (const mode of ["plan", "execute"] as const) {
    assert.deepEqual(await dependencies(mode), {
      install: [],
      lint: ["install"],
      build: ["install"],
      deploy: ["build"],
    })
  }
})

test("CI.all runs whole workflows beside each other, and a step both ask for once", async () => {
  const ran: Array<string> = []
  const step = (id: string) => CI.step(id, function* () { if ((yield* CI.executionMode) === "execute") ran.push(id); return id })
  const lint = step("lint"), unit = step("test"), build = step("build")
  const a = CI.workflow("a", function* () { yield* lint; return yield* build })
  const b = CI.workflow("b", function* () { yield* unit; yield* build; return 2 })
  const list = CI.all([a, b, lint]), record = CI.all({ a, b }, { concurrency: 1 })
  // The results keep their types.
  const both = CI.workflow("both", function* () {
    const [built, two, linted]: readonly [string, number, string] = yield* list
    const named: { readonly a: string; readonly b: number } = yield* record
    return [built, two, linted, named]
  })
  const plan = await CI.runPromise(both, { mode: "plan", output: "silent" })
  assert.deepEqual(plan.plan.nodes.map(node => node.id).sort(), ["build", "lint", "test"])
  const { value } = await CI.runPromise(both, { output: "silent" })
  assert.deepEqual(value, ["build", 2, "lint", { a: "build", b: 2 }])
  assert.deepEqual(ran.sort(), ["build", "lint", "test"])
  ran.length = 0
  await CI.runPromise(CI.on({ Push: CI.all([a, b]) }), { output: "silent" })
  assert.deepEqual(ran.sort(), ["build", "lint", "test"])
})
