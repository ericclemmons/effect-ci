import * as CI from "@effect-ci/ci"
import * as CIInternal from "@effect-ci/ci/internal"
import type { WorkflowStep, WorkflowStepConfig } from "cloudflare:workers"
import { commandFailure, nativeCommandError, restoreCommandError } from "./command-error.ts"
import { commandCheckpointError } from "./action-checkpoint-error.ts"

/** One sequence per action, reset when the Workflow interpreter is replayed. */
export const makeCommandStepExecutor = (step: Pick<WorkflowStep, "do">) => {
  const sequences = new Map<string, number>()
  return (request: Pick<CI.CommandExecutionRequest, "command" | "commandIndex" | "stepId" | "workspace" | "timeout"> & { sensitive?: boolean },
    execute: () => Promise<CI.CommandExecutionResult>) => {
    const sequence = request.commandIndex ?? (sequences.get(request.stepId) ?? 0) + 1
    sequences.set(request.stepId, sequence)
    // Tuple encoding avoids collisions between user action names and suffixes.
    return executeCommandStep(step, request, execute,
      `command:${JSON.stringify([request.stepId, sequence])}`)
  }
}

/** The native checkpoint must see a command failure before it records success. */
export const executeCommandStep = async (
  step: Pick<WorkflowStep, "do">,
  request: Pick<CI.CommandExecutionRequest, "command" | "stepId" | "workspace" | "timeout"> & { sensitive?: boolean },
  execute: () => Promise<CI.CommandExecutionResult>,
  checkpointName = request.stepId,
): Promise<CI.CommandExecutionResult> => {
  const config = {
    ...(request.sensitive ? { sensitive: "output" } : {}),
    // Effect retries the step's body; a checkpoint never repeats a command on its own.
    retries: { limit: 0, delay: 0, backoff: "constant" },
    ...(request.timeout === undefined ? {} : { timeout: request.timeout }),
  } as WorkflowStepConfig
  return step.do(checkpointName, config, async () => {
    const result = await execute().catch((error: unknown) => { throw nativeCommandError(error) })
    if (result.exitCode !== 0) {
      throw nativeCommandError(commandFailure(request, result))
    }
    return result
  }).catch((error: unknown) => {
    error = restoreCommandError(error, { stepId: request.stepId, command: request.command, cwd: request.workspace.cwd })
    error = commandCheckpointError(error, { ...request, checkpoint: checkpointName })
    if (error instanceof CI.CommandError || error instanceof CIInternal.CommandCheckpointError || error instanceof CIInternal.CommandExecutionError) throw error
    // Workflow failures cross a serialization boundary. Restore command error
    // metadata from our own exact message format rather than replacing exit 7
    // (or its stderr) with a generic exit 1.
    const message = error instanceof Error ? error.message : ""
    const match = /^Command failed \((\d+)\): /.exec(message)
    if (match) {
      const prefix = `${match[0]}${request.command}`
      if (message === prefix || message.startsWith(`${prefix}\n`)) {
        throw new CI.CommandError({ stepId: request.stepId, command: request.command, cwd: request.workspace.cwd, exitCode: Number(match[1]), details: message.slice(prefix.length).trimStart() || undefined })
      }
    }
    throw error
  })
}
