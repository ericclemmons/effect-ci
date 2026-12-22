import * as CI from "@effect-ci/ci"
import * as CIInternal from "@effect-ci/ci/internal"

export const commandFailure = (request: { stepId: string; command: string; workspace: { cwd: string } }, result: CI.CommandExecutionResult) => {
  const output = CIInternal.boundedCommandOutput(result.stdout, result.stderr)
  return new CI.CommandError({ stepId: request.stepId, command: request.command, cwd: request.workspace.cwd, exitCode: result.exitCode, details: output.stderr || output.stdout || undefined, output })
}
/** The message carries the diagnostics, for a boundary that keeps an error's message only:
 * only known project-command ones, never arbitrary host causes. */
export const describedCommandError = (error: CI.CommandError): CI.CommandError => {
  const message = error.output && CIInternal.encodeCommandDiagnostics({ version: 1, stepId: error.stepId,
    command: error.command, cwd: error.cwd, exitCode: error.exitCode, output: error.output })
  return message ? Object.assign(error, { message }) : error
}
/** A command's error as a native checkpoint keeps it: a plain Error, because Workflows puts any other
 * name before the message, and restoreCommandError reads the message whole. */
export const nativeCommandError = (error: unknown): unknown =>
  error instanceof CI.CommandError ? new Error(describedCommandError(error).message)
    : error instanceof CIInternal.CommandExecutionError || error instanceof CIInternal.CommandCheckpointError ? new Error(error.message)
    : error
export const restoreCommandError = (error: unknown, expected: { stepId: string; command?: string; cwd?: string }): unknown => {
  if (expected.command !== undefined && expected.cwd !== undefined) {
    const unknown = new CIInternal.CommandExecutionError({ stepId: expected.stepId, command: expected.command, cwd: expected.cwd })
    // Hosts from before the errors were schemas stored it with the class's name in front.
    if (error instanceof Error && error.message.replace(/^CommandExecutionError: /, "") === unknown.message) return unknown
  }
  const d = CIInternal.decodeCommandDiagnostics(error instanceof Error ? error.message : undefined, expected)
  return d ? new CI.CommandError({ stepId: d.stepId, command: d.command, cwd: d.cwd, exitCode: d.exitCode, details: d.output.stderr || d.output.stdout || undefined, output: d.output }) : error
}
