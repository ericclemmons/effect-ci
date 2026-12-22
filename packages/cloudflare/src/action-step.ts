import * as CI from "@effect-ci/ci"
import * as CIInternal from "@effect-ci/ci/internal"
import * as Effect from "effect/Effect"
import type * as Duration from "effect/Duration"
import * as Cause from "effect/Cause"
import * as Exit from "effect/Exit"
import type { WorkflowStep, WorkflowStepConfig } from "cloudflare:workers"
import { nativeCommandError, restoreCommandError } from "./command-error.ts"
import { ActionCheckpointError, actionCheckpointError } from "./action-checkpoint-error.ts"

type HandleData = { readonly provider: string; readonly value: any }

type WorkspaceData = {
  readonly id: string
  readonly cwd: string
  readonly revision?: HandleData
}

type CheckpointData = {
  readonly name: string
  readonly workspace: WorkspaceData
  readonly handle: HandleData
}

type ActionValue =
  | { readonly kind: "workspace"; readonly data: WorkspaceData }
  | { readonly kind: "checkpoint"; readonly data: CheckpointData }
  | { readonly kind: "artifact"; readonly data: { readonly name: string; readonly paths: ReadonlyArray<string>; readonly checkpoint: CheckpointData } }
  | { readonly kind: "void"; readonly data: null }
  // The provider validates ordinary structured-clone values at its boundary.
  | { readonly kind: "value"; readonly data: any }

const workspaceData = (workspace: CI.Workspace): WorkspaceData => ({
  id: workspace.id!, cwd: workspace.cwd,
  ...(workspace.revision === undefined ? {} : { revision: { provider: workspace.revision.provider, value: workspace.revision.value } }),
})

const checkpointData = (checkpoint: CI.WorkspaceCheckpoint): CheckpointData => ({
  name: checkpoint.name, workspace: workspaceData(checkpoint.workspace),
  handle: { provider: checkpoint.handle.provider, value: checkpoint.handle.value },
})

const encodeValue = (value: unknown): ActionValue => {
  if (value instanceof CI.Workspace) return { kind: "workspace", data: workspaceData(value) }
  if (value instanceof CI.WorkspaceCheckpoint) return { kind: "checkpoint", data: checkpointData(value) }
  if (value instanceof CI.WorkspaceArtifact) return {
    kind: "artifact", data: { name: value.name, paths: value.paths, checkpoint: checkpointData(value.checkpoint) },
  }
  return value === undefined ? { kind: "void", data: null } : { kind: "value", data: value }
}

const restoreWorkspace = (data: WorkspaceData): CI.Workspace => CI.Workspace.remote(data.id, data.cwd, data.revision)
const restoreCheckpoint = (data: CheckpointData): CI.WorkspaceCheckpoint =>
  new CI.WorkspaceCheckpoint(data.name, restoreWorkspace(data.workspace), data.handle)

const decodeValue = (value: ActionValue): unknown => {
  switch (value.kind) {
    case "workspace": return restoreWorkspace(value.data)
    case "checkpoint": return restoreCheckpoint(value.data)
    case "artifact": return new CI.WorkspaceArtifact(value.data.name, value.data.paths, restoreCheckpoint(value.data.checkpoint))
    case "void": return undefined
    case "value": return value.data
  }
}

export interface ActionExecutionResult {
  readonly value: unknown
  readonly commands: ReadonlyArray<CI.PlannedCommand>
  readonly events?: ReadonlyArray<CI.RuntimeEvent>
  readonly metadata?: Pick<CI.PlanNode, "artifacts" | "secrets" | "approvals">
}

/** Runs a host's own work, never a step of a workflow, in one native checkpoint. */
export interface ActionExecutor {
  readonly execute: (request: {
    readonly sensitive?: boolean
    readonly stepId: string
    readonly options: Pick<WorkflowStepConfig, "retries"> & { readonly timeout?: Duration.Input }
    readonly run: (attempt: number) => Effect.Effect<ActionExecutionResult, unknown, any>
  }) => Effect.Effect<ActionExecutionResult, unknown, any>
}

export const makeActionExecutor = (
  step: Pick<WorkflowStep, "do">,
  activeBodies: Set<string>,
): ActionExecutor => ({
  execute: (request) => Effect.gen(function* () {
    const services = yield* Effect.context<any>()
    const result = yield* Effect.tryPromise({
      try: () => step.do(`action:${JSON.stringify(request.stepId)}`, {
        ...(request.sensitive ? { sensitive: "output" } : {}),
        retries: request.options.retries ?? { limit: 0, delay: 0, backoff: "constant" },
        ...(request.options.timeout === undefined ? {} : { timeout: request.options.timeout }),
      } as WorkflowStepConfig, async (context) => {
        activeBodies.add(request.stepId)
        try {
          const body = request.run(context.attempt).pipe(
            Effect.tapCause(cause => Effect.logWarning("Action attempt failed; native policy decides retry", cause)),
            Effect.annotateLogs({ "ci.step": request.stepId, "ci.attempt": context.attempt }),
          )
          // Native timeout owns the retry history; Effect timeout additionally
          // interrupts fibers so an expired attempt cannot later commit a result.
          const timed = request.options.timeout === undefined ? body : body.pipe(Effect.timeout(request.options.timeout))
          const exit = await Effect.runPromiseExitWith(services)(timed)
          // Preserve original errors, including a provider's NonRetryableError.
          if (Exit.isFailure(exit)) throw nativeCommandError(Cause.squash(exit.cause))
          const result = exit.value
          return {
            commands: result.commands,
            events: result.events ?? [],
            ...(result.metadata ? { metadata: result.metadata } : {}),
            value: encodeValue(result.value),
          }
        } finally {
          activeBodies.delete(request.stepId)
        }
      }),
      catch: (cause) => {
        const error = actionCheckpointError(restoreCommandError(cause, { stepId: request.stepId }), request.stepId)
        return error instanceof CI.CommandError || error instanceof CIInternal.CommandExecutionError ||
          error instanceof CIInternal.CommandCheckpointError || error instanceof ActionCheckpointError
          ? error : new Cause.UnknownError(error, error instanceof Error ? error.message : String(error))
      },
    })
    return {
      commands: result.commands,
      events: result.events,
      ...(result.metadata ? { metadata: result.metadata } : {}),
      value: decodeValue(result.value),
    }
  }),
})
