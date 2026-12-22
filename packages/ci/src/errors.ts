/** Every failure a workflow can catch by its tag, and those only runners and hosts see.
 * Each `message` is a field, not a getter: a Cloudflare Workflow copies only an error's own properties. */
import * as Schema from "effect/Schema"

const messageOf = (cause: unknown): string => cause instanceof Error ? cause.message
  : typeof cause === "object" && cause !== null && "_tag" in cause ? String(cause._tag) : String(cause)

/** A command exited with a code other than 0. */
export class CommandError extends Schema.TaggedError<CommandError>()("CommandError", {
  stepId: Schema.String,
  command: Schema.String,
  cwd: Schema.String,
  exitCode: Schema.Int,
  details: Schema.optional(Schema.String),
  output: Schema.optional(Schema.Struct({
    stdout: Schema.String,
    stderr: Schema.String,
    truncated: Schema.Boolean,
  })),
}) {
  override readonly message: string = `Command failed (${this.exitCode}): ${this.command}${this.details ? `\n${this.details}` : ""}`
}

/** The provider did not acknowledge the checkpoint; no process exit is known. */
export class CommandCheckpointError extends Schema.TaggedError<CommandCheckpointError>()("CommandCheckpointError", {
  stepId: Schema.String,
  command: Schema.String,
  cwd: Schema.String,
  checkpoint: Schema.optional(Schema.String),
}) {
  readonly stage = "checkpoint-ack"
  readonly processExitCode = null
  readonly effects = "unknown"
  override readonly message: string = `Native command checkpoint acknowledgement failed (stage=checkpoint-ack; process exit unknown): ${this.command}. External effects may already exist; reconcile the same identity, never retry automatically`
}

/** The container executor returned no process result. This is not an exit 1. */
export class CommandExecutionError extends Schema.TaggedError<CommandExecutionError>()("CommandExecutionError", {
  stepId: Schema.String,
  command: Schema.String,
  cwd: Schema.String,
  /** What the host knows that may explain it, such as the Container running out of memory. */
  hint: Schema.optional(Schema.String),
}) {
  readonly stage = "container-execution"
  readonly processExitCode = null
  readonly effects = "unknown"
  override readonly message: string = `Container command result unavailable (stage=container-execution; process exit unknown): ${this.command}. External effects may already exist; reconcile the same identity, never retry automatically${this.hint ? `. ${this.hint}` : ""}`
}

/** Why `workspace.exec` failed: the command's own exit, or a runner that can't say how it ended. */
export type CommandFailure = CommandError | CommandCheckpointError | CommandExecutionError

/** A person, or a variable set for them, said no. */
export class ApprovalRejected extends Schema.TaggedError<ApprovalRejected>()("ApprovalRejected", {
  stepId: Schema.String,
  message: Schema.String,
  actor: Schema.optional(Schema.String),
}) {}

/** Nobody could be asked, or nobody answered. */
export class ApprovalUnavailable extends Schema.TaggedError<ApprovalUnavailable>()("ApprovalUnavailable", {
  stepId: Schema.String,
  message: Schema.String,
}) {}

export type ApprovalError = ApprovalRejected | ApprovalUnavailable

export const isApprovalError = (error: unknown): error is ApprovalError =>
  error instanceof ApprovalRejected || error instanceof ApprovalUnavailable

export class SecretError extends Schema.TaggedError<SecretError>()("SecretError", {
  secret: Schema.String,
  /** Why it can't be used, when it isn't just missing. */
  reason: Schema.optional(Schema.String),
}) {
  override readonly message: string = this.reason ?? `Missing required secret: ${this.secret}`
}

/** A file, checkpoint or artifact of the workspace could not be read or stored. */
export class WorkspaceError extends Schema.TaggedError<WorkspaceError>()("WorkspaceError", {
  message: Schema.String,
  path: Schema.optional(Schema.String),
  cause: Schema.optional(Schema.Defect()),
}) {}

/** The run's source could not be checked out or compared. */
export class SourceError extends Schema.TaggedError<SourceError>()("SourceError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  static from(cause: unknown): SourceError {
    return cause instanceof SourceError ? cause : new SourceError({ message: messageOf(cause), cause })
  }
}

export class ImageNotFoundError extends Schema.TaggedError<ImageNotFoundError>()("ImageNotFoundError", {
  dockerfile: Schema.String,
}) {
  override readonly message: string = `CI.image: no Dockerfile at ${this.dockerfile}. Name it relative to the workflow file: ` +
      `CI.image(new URL("./Dockerfile", import.meta.url))`
}

/** The workflow, or one step of it, runs in another of the host's images. */
export class ImageRequiredError extends Schema.TaggedError<ImageRequiredError>()("ImageRequiredError", {
  /** Relative to the project: a host that lacks the image builds it from the run's own checkout. */
  dockerfile: Schema.String,
  image: Schema.String,
  current: Schema.String,
  /** The step that asks, when the whole workflow doesn't. */
  step: Schema.optional(Schema.String),
}) {
  override readonly message: string = `CI_IMAGE_REQUIRED: this workflow runs in the host's "${this.image}" image (${this.dockerfile}), not "${this.current}"`
}

/** A step failed, and so did the steps that undo it. */
export class RollbackError extends Schema.TaggedError<RollbackError>()("RollbackError", {
  stepId: Schema.String,
  original: Schema.Defect(),
  rollback: Schema.Defect(),
}) {
  override readonly message: string = `Rollback for ${this.stepId} failed after the original step failed`
  override get cause(): unknown {
    return new StepsFailed({ errors: [this.original, this.rollback] })
  }
}

/** Several steps of a `CI.all` failed. One failure alone keeps its own error. */
export class StepsFailed extends Schema.TaggedError<StepsFailed>()("StepsFailed", {
  errors: Schema.Array(Schema.Defect()),
}) {
  override readonly message: string = [`${this.errors.length} steps failed:`, ...this.errors.map((error) => `  ${messageOf(error)}`)].join("\n")
}

/** A step left its concurrency group before it finished. */
export class StepCanceled extends Schema.TaggedError<StepCanceled>()("StepCanceled", {
  group: Schema.String,
  reason: Schema.Literals(["running", "waiting", "canceled", "full"]),
}) {
  override readonly message: string = `Step in ${this.group}: ${this.reason}`
}

export class ToolchainError extends Schema.TaggedError<ToolchainError>()("ToolchainError", {
  cwd: Schema.String,
  message: Schema.String,
}) {}

export class WorkflowPlanError extends Schema.TaggedError<WorkflowPlanError>()("WorkflowPlanError", {
  message: Schema.String,
}) {}

/** A failure of the runtime itself, which no workflow is expected to handle by tag. */
export class WorkflowOperationError extends Schema.TaggedError<WorkflowOperationError>()("WorkflowOperationError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  static from(cause: unknown): WorkflowOperationError {
    return new WorkflowOperationError({ message: messageOf(cause), cause })
  }
}
