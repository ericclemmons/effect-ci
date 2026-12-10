import assert from "node:assert/strict"
import test from "node:test"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Logger from "effect/Logger"
import * as CI from "./index.ts"

// An executor that records which commands overlap in time.
const tracking = () => {
  const running = new Set<string>(), overlaps = new Set<string>(), order: string[] = []
  const executor: CI.CommandExecutor = {
    execute: ({ command }) => Effect.gen(function* () {
      for (const other of running) overlaps.add([other, command].sort().join(" + "))
      running.add(command); order.push(`start ${command}`)
      yield* Effect.sleep(50)
      running.delete(command); order.push(`end ${command}`)
      return { exitCode: 0, stdout: "", stderr: "" }
    }),
  }
  return { executor, overlaps, order }
}

const checkout = CI.action("checkout", () => function* () { return CI.Workspace.local("/repo") })
const command = (id: string, options: CI.ActionOptions = {}) => CI.action(id, () => function* () {
  const workspace = yield* checkout()
  return yield* workspace.exec(id)
}, options)

test("independent actions yielded one after another run concurrently", async () => {
  const lint = command("lint"), typecheck = command("typecheck"), test = command("test")
  const workflow = CI.workflow("checks", function* () {
    yield* lint()
    yield* typecheck()
    yield* test()
  })
  const { executor, overlaps } = tracking()
  const run = await CI.runPromise(workflow, { output: "silent", executor })
  assert.deepEqual([...overlaps].sort(), ["lint + test", "lint + typecheck", "test + typecheck"])
  // The same plan `effect-ci plan` shows: siblings, no edges between them.
  const planned = await CI.runPromise(workflow, { mode: "plan", output: "silent" })
  for (const result of [run, planned]) {
    assert.deepEqual(Object.fromEntries(result.plan.nodes.map(node => [node.id, [...node.dependencies, ...node.after]])), {
      checkout: [], lint: ["checkout"], typecheck: ["checkout"], test: ["checkout"],
    })
  }
})

test("prerequisites an action's construction yields run concurrently too", async () => {
  const lint = command("lint"), build = command("build")
  const release = CI.action("release", function* () {
    yield* lint()
    const workspace = yield* build()
    return () => workspace.exec("release")
  })
  const { executor, overlaps } = tracking()
  await CI.runPromise(CI.workflow("release", () => release()), { output: "silent", executor })
  assert.deepEqual([...overlaps], ["build + lint"])
})

test("an ordered action waits for everything yielded before it", async () => {
  const lint = command("lint"), test = command("test")
  const deploy = command("deploy", { ordered: true })
  const workflow = CI.workflow("ordered", function* () {
    yield* lint()
    yield* test()
    yield* deploy()
  })
  const { executor, overlaps, order } = tracking()
  const run = await CI.runPromise(workflow, { output: "silent", executor })
  assert.deepEqual([...overlaps], ["lint + test"])
  assert.ok(order.indexOf("start deploy") > order.indexOf("end lint"))
  assert.ok(order.indexOf("start deploy") > order.indexOf("end test"))
  assert.deepEqual(run.plan.nodes.find(node => node.id === "deploy")?.after, ["lint", "test"])
})

test("actions started early see the services the runner provides on the workflow", async () => {
  // The CLI provides its runner services (Vite+ detection, log level, step logger)
  // on `workflow.effect`; an action started concurrently must still see them.
  const Runner = Context.Reference<string>("test/Runner", { defaultValue: () => "missing" })
  const seen: Record<string, string> = {}
  const logged: string[] = []
  const command = (id: string) => CI.action<void>(id, () => function* () {
    yield* checkout()
    yield* Effect.sleep(20)
    seen[id] = yield* Runner
    yield* Effect.logInfo(id)
  })
  const lint = command("lint"), build = command("build")
  const deploy = CI.action<void>("deploy", function* () {
    yield* build()
    return function* () { seen.deploy = yield* Runner }
  })
  const workflow = CI.workflow("provided", function* () {
    yield* lint()
    yield* deploy()
  })
  await CI.runPromise({ ...workflow, effect: workflow.effect.pipe(
    Effect.provideService(Runner, "provided"),
    Effect.provide(Logger.layer([Logger.make(({ message }) => { logged.push(String(message)) })])),
  ) }, { output: "silent" })
  assert.deepEqual(seen, { lint: "provided", build: "provided", deploy: "provided" })
  assert.deepEqual(logged.sort(), ["build", "lint"])
})

test("a failed check does not start an ordered deploy; independent checks still finish", async () => {
  let deployed = false, tested = false
  const lint = CI.check("lint", () => function* () { return yield* Effect.fail(Error("lint failed")) })
  const test = CI.check("test", () => function* () {
    if ((yield* CI.executionMode) === "plan") return
    yield* Effect.sleep(30); tested = true
  })
  const deploy = CI.action<void>("deploy", () => function* () { if ((yield* CI.executionMode) === "execute") deployed = true }, { ordered: true })
  await assert.rejects(CI.runPromise(CI.workflow("gate", function* () {
    yield* lint(); yield* test(); yield* deploy()
  }), { output: "silent" }), /lint failed/)
  assert.equal(tested, true)
  assert.equal(deployed, false)
})
