import assert from "node:assert/strict"
import test from "node:test"
import * as Cause from "effect/Cause"
import * as Effect from "effect/Effect"
import * as Schedule from "effect/Schedule"
import * as Schema from "effect/Schema"
import * as CI from "./index.ts"

class Flaky extends Schema.TaggedError<Flaky>()("Flaky", { attempt: Schema.Int }) {}

const run = <A>(workflow: Pick<CI.Workflow<A>, "id" | "effect">) => CI.runPromise(workflow, { output: "silent" })
const statuses = (nodes: ReadonlyArray<CI.PlanNode>) => Object.fromEntries(nodes.map((node) => [node.id, node.status]))

test("a step is an Effect: catchTag sees its typed error, and the caught failure shows a warning", async () => {
  const lint = CI.step("lint", function* () {
    return yield* new Flaky({ attempt: 1 })
  }) satisfies CI.Step<never, Flaky>
  const events: Array<string> = []
  const result = await CI.runPromise(CI.workflow("caught", function* () {
    return yield* lint.pipe(Effect.catchTag("Flaky", (error) => Effect.succeed(`handled attempt ${error.attempt}`)))
  }), {
    output: "silent",
    onEvent: (event) => { if (event.type === "step.status") events.push(event.status) },
  })
  assert.equal(result.value, "handled attempt 1")
  assert.deepEqual(statuses(result.plan.nodes), { lint: "warning" })
  assert.deepEqual(events.slice(-2), ["failed", "warning"])
})

test("a failure nothing catches stays failed", async () => {
  const lint = CI.step("lint", () => Effect.fail(new Flaky({ attempt: 1 })))
  let seen: ReadonlyArray<CI.PlanNode> = []
  await assert.rejects(CI.runPromise(CI.workflow("uncaught", lint), {
    output: "silent", onAttempt: (attempt) => { seen = attempt.plan.nodes },
  }), Flaky)
  assert.deepEqual(statuses(seen), { lint: "failed" })
})

test("retry repeats the body, not the steps it yields, and takes Effect's own options", async () => {
  const bodies = { install: 0, test: 0 }
  const install = CI.step("install", () => Effect.sync(() => { bodies.install++ }))
  const flaky = CI.step("test", function* () {
    yield* install
    bodies.test++
    const attempt = yield* CI.Attempt
    if (attempt < 3) return yield* new Flaky({ attempt })
    return attempt
  }).pipe(CI.retry({ times: 5, schedule: Schedule.spaced(1), while: (error) => error.attempt < 3 }))
  const result = await run(CI.workflow("retry", flaky))
  assert.equal(result.value, 3)
  assert.deepEqual(bodies, { install: 1, test: 3 })
})

test("a timeout before a retry covers each attempt; after it, all of them", async () => {
  const slowOnce = (id: string, attempts: Array<number>) => CI.step(id, function* () {
    const attempt = yield* CI.Attempt
    attempts.push(attempt)
    if (attempt === 1) yield* Effect.sleep("1 minute")
  })
  const each: Array<number> = [], total: Array<number> = []
  await run(CI.workflow("each", slowOnce("each", each).pipe(CI.timeout("50 millis"), CI.retry({ times: 1 }))))
  assert.deepEqual(each, [1, 2])
  await assert.rejects(run(CI.workflow("total", slowOnce("total", total).pipe(CI.retry({ times: 1 }), CI.timeout("50 millis")))),
    Cause.isTimeoutError)
  assert.deepEqual(total, [1])
})

test("a Promise body is a type error, and in JavaScript a plan error, that says what to write", async () => {
  // @ts-expect-error A step's body is an Effect.
  const notes = CI.step("notes", async () => { throw new Error("never seen") })
  await assert.rejects(CI.runPromise(CI.workflow("promise body", notes), { mode: "plan", output: "silent" }),
    /Step notes: A step's body is function\* \(\) \{ … \} or an Effect, never a Promise\. For a Promise, write: function\* \(\) \{ return yield\* Effect\.tryPromise\(\{ try/)
})
