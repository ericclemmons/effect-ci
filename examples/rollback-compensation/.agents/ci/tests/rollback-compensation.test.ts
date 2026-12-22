import assert from "node:assert/strict"
import * as CI from "@effect-ci/ci"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"

import workflow from "../../ci.ts"

class FixtureError extends Schema.TaggedError<FixtureError>()("FixtureError", { message: Schema.String }) {}

const planned = await CI.runPromise(workflow, { mode: "plan", output: "silent" })

assert.equal(
  planned.plan.nodes.find((node) => node.id === "redeploy previous version")?.rollbackFor,
  "deploy with retries",
)

let deployments = 0
let rollbacks = 0
const executor: CI.CommandExecutor = {
  execute: ({ command, stepId, workspace }) => {
    if (command === "echo deploy") {
      deployments++

      return Effect.fail(new CI.CommandError({ stepId, command, cwd: workspace.cwd, exitCode: 1 }))
    }

    rollbacks++

    return Effect.succeed({ exitCode: 0, stderr: "", stdout: "" })
  },
}

await assert.rejects(
  CI.runPromise(workflow, { executor, output: "silent" }),
  (error) => error instanceof CI.CommandError,
)

assert.equal(deployments, 3)
assert.equal(rollbacks, 1)

const failedRollback = CI.step("failed rollback", () => Effect.fail(new FixtureError({ message: "rollback failed" })))
const failedDeployWithRollback = CI.step("failed deployment with rollback", () =>
  Effect.fail(new FixtureError({ message: "deployment failed" }))).pipe(CI.rollback(failedRollback))
const doublyFailed = CI.workflow("failed-compensation", function* () {
  yield* failedDeployWithRollback
})

await assert.rejects(
  CI.runPromise(doublyFailed, { output: "silent" }),
  (error) => error instanceof CI.RollbackError &&
    error.original instanceof Error && error.original.message === "deployment failed" &&
    error.rollback instanceof Error && error.rollback.message === "rollback failed",
)

const unwindOrder: Array<string> = []
const firstRollback = CI.step("rollback first completed step", () => Effect.sync(() => {
  unwindOrder.push("first")
}))
const first = CI.step("first completed step", () => Effect.void).pipe(CI.rollback(firstRollback))
const secondRollback = CI.step("rollback second completed step", () => Effect.sync(() => {
  unwindOrder.push("second")
}))
const second = CI.step("second completed step", function* () {
  yield* first
}).pipe(CI.rollback(secondRollback))
const failingCheck = CI.step("failing post-deploy check", function* () {
  yield* second
  return yield* new FixtureError({ message: "health check failed" })
})

await assert.rejects(
  CI.runPromise(
    CI.workflow("reverse-order-rollback", function* () {
      yield* failingCheck
    }),
    { output: "silent" },
  ),
  /health check failed/,
)

assert.deepEqual(unwindOrder, ["second", "first"])
