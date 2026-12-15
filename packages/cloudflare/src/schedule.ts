import type { WorkflowCronSchedule, WorkflowStep } from "cloudflare:workers"
import * as Cron from "effect/Cron"

type ScheduledSource = {
  readonly repository: string
  readonly revision: string
  readonly ref: string
}

export interface WorkflowSchedule<Environment> {
  readonly schedule: string
  readonly source: (environment: Environment) => Promise<ScheduledSource>
}

const utc = (expression: string) => {
  if (expression.trim().split(/\s+/).length !== 5) {
    throw new Error("Expected a five-field UTC cron expression")
  }
  return Cron.parseUnsafe(expression, "UTC")
}

/** Map a project's schedule export to native Workflow schedules at deployment. */
export const workflowSchedules = ({ schedule }: { readonly schedule: string }): [string] => {
  utc(schedule)
  return [schedule]
}

/** A native scheduled instance has no caller-supplied repository or revision. */
export const scheduledParameters = async <Environment>(
  tick: WorkflowCronSchedule,
  step: WorkflowStep,
  environment: Environment,
  config: WorkflowSchedule<Environment> | undefined,
) => {
  if (!config) {
    throw new Error("Scheduled checkout is not configured")
  }
  if (tick.cron !== config.schedule || !Number.isFinite(tick.scheduledTime) ||
      !Cron.match(utc(config.schedule), tick.scheduledTime)) {
    throw new Error(`Unexpected Workflow schedule: ${tick.cron} at ${tick.scheduledTime}`)
  }
  // A replay must not follow a default branch that moved while the run was suspended.
  const { repository, revision, ref } = await step.do("ci:scheduled-source", () => config.source(environment))
  return {
    repository, revision,
    event: { type: "schedule" as const, ref, payload: { cron: tick.cron, scheduledTime: tick.scheduledTime } },
  }
}
