import * as CI from "@effect-ci/ci"
import * as Cloudflare from "@effect-ci/cloudflare"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers"
import workflow from "../../../../examples/rollback-compensation/.agents/ci.ts"

class RollbackProbeError extends Schema.TaggedError<RollbackProbeError>()("RollbackProbeError", { message: Schema.String }) {}

// Failure injection belongs only to this authenticated test host. The consumer
// workflow and its rollback policy remain unchanged; no deployment occurs.
export class RollbackExhaustionWorkflow extends WorkflowEntrypoint<Cloudflare.WorkflowEnvironment, Cloudflare.WorkflowParameters> {
  override async run(event: Readonly<WorkflowEvent<Cloudflare.WorkflowParameters>>, step: WorkflowStep) {
    const binding = this.env.Workspace ?? (this.ctx.exports as unknown as {
      WorkspaceContainer: DurableObjectNamespace
    }).WorkspaceContainer
    const runner = Cloudflare.makeRunner({
      binding, step, workspaceId: event.instanceId,
      repository: event.payload.repository, revision: event.payload.revision,
      root: "examples/rollback-compensation", reuseWorkspace: false,
      // Failure policy is the subject here, not apt/bootstrap availability.
      container: { image: "workspace" },
    })
    const result = await CI.runPromise(workflow, {
      ci: true, env: "cloudflare", output: "silent",
      source: runner.source, 
      workspaceFileSystem: runner.fileSystem, workspacePersistence: runner.persistence,
      executor: {
        execute: (request) => runner.executor.execute({
          ...request,
          command: request.command === "echo deploy"
            ? "echo expected-deployment-failure >&2; exit 7"
            : request.command,
        }),
      },
    })
    return result.plan
  }
}

const rollbackFirst = CI.step("rollback first", () => Effect.succeed("first reverted")).pipe(CI.timeout(1000))
const first = CI.step("release first", () => Effect.succeed("first released")).pipe(CI.timeout(1000), CI.rollback(rollbackFirst))
const rollbackSecond = CI.step("rollback second", () => Effect.succeed("second reverted")).pipe(CI.timeout(1000))
const second = CI.step("release second", function* () {
  yield* first
  return yield* Effect.succeed("second released")
}).pipe(CI.timeout(1000), CI.rollback(rollbackSecond))
const health = CI.step("health gate", function* () {
  yield* second
  return yield* new RollbackProbeError({ message: "expected-health-regression" })
}).pipe(CI.retry({ times: 1 }))

export const reverseRollbackProbe = CI.workflow("reverse-rollback", () => health)
