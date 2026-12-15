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
const command = (id: string) => CI.action(id, () => function* () {
  const workspace = yield* checkout()
  return yield* workspace.exec(id)
})

const edges = (plan: CI.WorkflowPlan) => Object.fromEntries(plan.nodes.map(node => [node.id, { dependencies: node.dependencies, after: node.after }]))

test("actions yielded one after another run in order, and the plan shows it", async () => {
  const lint = command("lint"), typecheck = command("typecheck"), test = command("test")
  const workflow = CI.workflow("checks", function* () {
    yield* lint()
    yield* typecheck()
    yield* test()
  })
  const { executor, overlaps, order } = tracking()
  const run = await CI.runPromise(workflow, { output: "silent", executor })
  assert.deepEqual([...overlaps], [])
  assert.deepEqual(order, ["start lint", "end lint", "start typecheck", "end typecheck", "start test", "end test"])
  const planned = await CI.runPromise(workflow, { mode: "plan", output: "silent" })
  for (const result of [run, planned]) {
    assert.deepEqual(edges(result.plan), {
      checkout: { dependencies: [], after: [] },
      lint: { dependencies: ["checkout"], after: [] },
      typecheck: { dependencies: ["checkout"], after: ["lint"] },
      test: { dependencies: ["checkout"], after: ["typecheck"] },
    })
  }
})

test("Effect.all runs actions concurrently as siblings; what follows waits for all of them", async () => {
  const lint = command("lint"), typecheck = command("typecheck"), deploy = command("deploy")
  const workflow = CI.workflow("checks", function* () {
    yield* Effect.all([lint(), typecheck()], { concurrency: "unbounded" })
    yield* deploy()
  })
  const { executor, overlaps, order } = tracking()
  const run = await CI.runPromise(workflow, { output: "silent", executor })
  assert.deepEqual([...overlaps], ["lint + typecheck"])
  assert.ok(order.indexOf("start deploy") > order.indexOf("end lint"))
  assert.ok(order.indexOf("start deploy") > order.indexOf("end typecheck"))
  const planned = await CI.runPromise(workflow, { mode: "plan", output: "silent" })
  for (const result of [run, planned]) {
    assert.deepEqual(edges(result.plan), {
      checkout: { dependencies: [], after: [] },
      lint: { dependencies: ["checkout"], after: [] },
      typecheck: { dependencies: ["checkout"], after: [] },
      deploy: { dependencies: ["checkout"], after: ["lint", "typecheck"] },
    })
  }
})

test("an action's definition orders its prerequisites the same way", async () => {
  const lint = command("lint"), build = command("build"), test = command("test")
  const release = CI.action("release", function* () {
    yield* lint()
    const [workspace] = yield* Effect.all([build(), test()], { concurrency: "unbounded" })
    return () => workspace.exec("release")
  })
  const { executor, overlaps, order } = tracking()
  const run = await CI.runPromise(CI.workflow("release", () => release()), { output: "silent", executor })
  assert.deepEqual([...overlaps], ["build + test"])
  assert.ok(order.indexOf("start build") > order.indexOf("end lint"))
  assert.deepEqual(edges(run.plan).release, { dependencies: ["build", "lint", "test"], after: [] })
  assert.deepEqual(edges(run.plan).build, { dependencies: ["checkout"], after: ["lint"] })
})

test("one workflow selects the right revision for each concurrent run and plan", async () => {
  const revision = CI.step("revision", function* () {
    const event = yield* CI.WorkflowEvent
    return event.sha
  })
  const workflow = CI.workflow("publish", function* ({ event }) {
    if (event._tag === "Push" && event.ref === "refs/heads/main") {
      const selected = yield* revision
      return [event.sha, selected]
    }
  })
  const runs = await Promise.all(["a", "b"].map(revision => CI.runPromise(workflow, {
    event: { _tag: "Push", raw: { provider: "github" }, ref: "refs/heads/main", sha: revision }, output: "silent",
  })))
  assert.deepEqual(runs.map(run => run.value), [["a", "a"], ["b", "b"]])
  const preview = await CI.runPromise(workflow, {
    mode: "plan", event: { _tag: "PullRequest", raw: { provider: "github" }, ref: "refs/heads/main" }, output: "silent",
  })
  assert.deepEqual(preview.plan.nodes, [])
})

test("actions see the services the runner provides on the workflow", async () => {
  // The CLI provides its runner services (Vite+ detection, log level, step logger)
  // on `workflow.effect`; every action, including concurrent ones, must see them.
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

test("a failed check stops what the workflow yields after it", async () => {
  let deployed = false
  const lint = CI.check("lint", () => function* () {
    if ((yield* CI.executionMode) === "execute") return yield* Effect.fail(Error("lint failed"))
  })
  const deploy = CI.action<void>("deploy", () => function* () { if ((yield* CI.executionMode) === "execute") deployed = true })
  const workflow = CI.workflow("gate", function* () { yield* lint(); yield* deploy() })
  await assert.rejects(CI.runPromise(workflow, { output: "silent" }), /lint failed/)
  assert.equal(deployed, false)
  const planned = await CI.runPromise(workflow, { mode: "plan", output: "silent" })
  assert.deepEqual(edges(planned.plan).deploy, { dependencies: [], after: ["lint"] })
})
