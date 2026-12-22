import assert from "node:assert/strict"
import test from "node:test"
import * as CI from "@effect-ci/ci"
import * as Effect from "effect/Effect"
import * as Cause from "effect/Cause"
import * as Exit from "effect/Exit"
import * as Schema from "effect/Schema"
import type { WorkflowStep, WorkflowStepConfig } from "cloudflare:workers"
import { makeActionExecutor, type ActionExecutionResult } from "../../../../packages/cloudflare/src/action-step.ts"
import { ActionCheckpointError } from "../../../../packages/cloudflare/src/action-checkpoint-error.ts"
import rollbackWorkflow from "../../../../examples/rollback-compensation/.agents/ci.ts"

class FixtureError extends Schema.TaggedError<FixtureError>()("FixtureError", { message: Schema.String }) {}

const execute = (step: Pick<WorkflowStep, "do">, active: Set<string>, request: Parameters<ReturnType<typeof makeActionExecutor>["execute"]>[0]) =>
  Effect.runPromise(makeActionExecutor(step, active).execute(request) as Effect.Effect<ActionExecutionResult, unknown>)

test("lost native ACK after a side effect stays failed and never reexecutes the body", async () => {
  let writes = 0, boundaries = 0
  const active = new Set<string>()
  const step = { async do(_name: string, options: WorkflowStepConfig, callback: (context: { attempt: number }) => Promise<unknown>) {
    boundaries++
    assert.equal(options.retries?.limit, 0)
    await callback({ attempt: 1 })
    throw Object.assign(Error("Attempt failed due to internal workflows error"), { name: "WorkflowInternalError" })
  } } as unknown as Pick<WorkflowStep, "do">
  await assert.rejects(execute(step, active, { stepId: "publish", options: {}, run: () =>
    Effect.sync(() => { writes++; return { value: "published", commands: [] } }) }), error => {
    assert.ok(error instanceof ActionCheckpointError)
    assert.equal(error.stepId, "publish")
    assert.equal(error.effects, "unknown")
    return true
  })
  assert.equal(writes, 1)
  assert.equal(boundaries, 1)
  assert.equal(active.size, 0)
})

test("failed action checkpoint stays failed while restoring both command streams", async () => {
  let calls = 0, failed = 0
  const step = { async do(_name: string, options: WorkflowStepConfig, callback: (context: { attempt: number }) => Promise<unknown>) {
    assert.equal(options.retries?.limit, 0)
    try { return await callback({ attempt: 1 }) }
    catch (error) { failed++; throw new Error((error as Error).message) }
  } } as unknown as Pick<WorkflowStep, "do">
  const output = { stdout: "compiler context\n", stderr: "missing export\n", truncated: false }
  const executor = makeActionExecutor(step, new Set())
  const exit = await Effect.runPromiseExit(executor.execute({ stepId: "compile", options: {}, run: () => {
    calls++
    return Effect.fail(new CI.CommandError({ stepId: "compile", command: "node check.mjs", cwd: "/workspace", exitCode: 7, details: output.stderr, output }))
  } }) as Effect.Effect<ActionExecutionResult, unknown>)
  assert.equal(Exit.isFailure(exit), true)
  if (Exit.isFailure(exit)) {
    const error = Cause.squash(exit.cause)
    assert.ok(error instanceof CI.CommandError); assert.deepEqual(error.output, output)
  }
  assert.equal(calls, 1); assert.equal(failed, 1)
})

const native = () => {
  const cache = new Map<string, unknown>()
  const attempts: Array<{ name: string; attempt: number; success: boolean }> = []
  const configs = new Map<string, WorkflowStepConfig>()
  const step = {
    async do(name: string, config: WorkflowStepConfig, callback: (context: { attempt: number }) => Promise<unknown>) {
      configs.set(name, config)
      if (cache.has(name)) return JSON.parse(JSON.stringify(cache.get(name)))
      for (let attempt = 1; ; attempt++) {
        try {
          const value = await callback({ attempt })
          attempts.push({ name, attempt, success: true })
          cache.set(name, JSON.parse(JSON.stringify(value)))
          return value
        } catch (error) {
          attempts.push({ name, attempt, success: false })
          if (attempt > (config.retries?.limit ?? 0)) throw error
        }
      }
    },
  } as unknown as Pick<WorkflowStep, "do">
  return { step, attempts, configs }
}

test("native action results restore artifact and checkpoint capabilities after JSON replay", async () => {
  const { step } = native()
  const executor = makeActionExecutor(step, new Set())
  const workspace = CI.Workspace.remote("fixture", "/workspace", { provider: "fixture", value: { id: "input" } })
  const checkpoint = new CI.WorkspaceCheckpoint("build", workspace, { provider: "fixture", value: { id: "output" } })
  const artifact = new CI.WorkspaceArtifact("worker", ["dist/worker.js"], checkpoint)
  for (const value of [checkpoint, artifact]) {
    let calls = 0
    const request = {
      stepId: value instanceof CI.WorkspaceArtifact ? "artifact" : "checkpoint",
      options: { timeout: 1000 },
      run: () => Effect.sync(() => { calls++; return { value, commands: [] } }),
    }
    // These fixture bodies require no services; the generic executor accepts any body environment.
    const execute = () => executor.execute(request) as Effect.Effect<ActionExecutionResult, unknown>
    await Effect.runPromise(execute())
    const replay = await Effect.runPromise(execute())
    assert.equal(calls, 1)
    const restored = replay.value instanceof CI.WorkspaceArtifact ? replay.value.checkpoint : replay.value
    assert.ok(restored instanceof CI.WorkspaceCheckpoint)
    assert.ok(restored.workspace instanceof CI.Workspace)
    assert.equal(typeof restored.restore, "function")
    assert.equal(restored.name, checkpoint.name)
    assert.equal(restored.workspace.id, workspace.id)
    assert.equal(restored.workspace.cwd, workspace.cwd)
    assert.deepEqual(restored.handle, checkpoint.handle)
    assert.deepEqual(restored.workspace.revision, workspace.revision)
    if (value instanceof CI.WorkspaceArtifact) {
      assert.ok(replay.value instanceof CI.WorkspaceArtifact)
      assert.equal(replay.value.name, artifact.name)
      assert.deepEqual(replay.value.paths, artifact.paths)
    }
  }
})

test("pure Effect bodies retry natively and replay without repeating work", async () => {
  const { step, attempts, configs } = native()
  const active = new Set<string>()
  let calls = 0
  const request = { stepId: "flaky", options: { retries: { limit: 2, delay: 0 } }, run: (attempt: number) => Effect.suspend(() => {
    calls++
    assert.ok(active.has("flaky"))
    return attempt < 3 ? Effect.fail(new FixtureError({ message: "transient" })) : Effect.succeed({ value: undefined, commands: [] })
  }) }
  await execute(step, active, request)
  await execute(step, active, request)
  assert.equal(calls, 3)
  assert.deepEqual(attempts.map((entry) => entry.success), [false, false, true])
  assert.equal(configs.get('action:"flaky"')?.retries?.limit, 2)
  assert.equal(active.size, 0)
})

test("timeout interrupts the Effect fiber and never commits a late result", async () => {
  const { step, attempts, configs } = native()
  const active = new Set<string>()
  let finished = false
  await assert.rejects(execute(step, active, { stepId: "slow", options: { timeout: 5 }, run: () => Effect.sleep("100 millis").pipe(
    Effect.andThen(Effect.sync(() => { finished = true; return { value: undefined, commands: [] } })),
  ) }))
  await new Promise((resolve) => setTimeout(resolve, 120))
  assert.equal(finished, false)
  assert.equal(active.size, 0)
  assert.equal(attempts.length, 1)
  assert.equal(configs.get('action:"slow"')?.timeout, 5)
})

test("native boundary preserves the original error for provider non-retryable classification", async () => {
  const original = new Error("terminal")
  let received: unknown
  const step = { async do(_name: string, _config: WorkflowStepConfig, callback: (context: { attempt: number }) => Promise<unknown>) {
    try { return await callback({ attempt: 1 }) }
    catch (error) { received = error; throw error }
  } } as unknown as Pick<WorkflowStep, "do">
  await assert.rejects(execute(step, new Set(), { stepId: "fail", options: {}, run: () => Effect.fail(original) }))
  assert.equal(received, original)
})

test("the consumer rollback runs once after the deploy's retries and preserves failure", async () => {
  let rollbacks = 0
  let deploys = 0
  await assert.rejects(CI.runPromise(rollbackWorkflow, {
    output: "silent",
    source: { checkout: Effect.sync(() => CI.Workspace.remote("fixture", "/workspace")) },
    executor: {
      execute: ({ command, stepId, workspace }) => Effect.suspend(() => {
        if (command === "echo deploy") {
          deploys++
          return Effect.fail(new CI.CommandError({ stepId, command, cwd: workspace.cwd, exitCode: 7, details: "expected failure" }))
        }
        assert.equal(command, "echo rollback")
        rollbacks++
        return Effect.succeed({ exitCode: 0, stdout: "rollback", stderr: "" })
      }),
    },
  }), /expected failure/)
  assert.equal(deploys, 3)
  assert.equal(rollbacks, 1)
})

test("completed steps unwind in reverse order after a later failure, once its retries are spent", async () => {
  const ran: string[] = []
  const log = (id: string) => CI.step(id, () => Effect.sync(() => { ran.push(id) })).pipe(CI.timeout("1 second"))
  const first = log("first").pipe(CI.rollback(log("rollback first")))
  const second = log("second").pipe(CI.rollback(log("rollback second")))
  const health = CI.step("health", () => Effect.suspend(() => {
    ran.push("health")
    return Effect.fail(new FixtureError({ message: "health regression" }))
  })).pipe(CI.retry({ times: 1 }))
  await assert.rejects(CI.runPromise(CI.workflow("reverse", function* () {
    yield* first
    yield* second
    yield* health
  }), { output: "silent" }), /health regression/)
  assert.deepEqual(ran, ["first", "second", "health", "health", "rollback second", "rollback first"])
})
