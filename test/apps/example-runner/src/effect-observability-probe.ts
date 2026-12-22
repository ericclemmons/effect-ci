import * as CI from "@effect-ci/ci"
import * as Cloudflare from "@effect-ci/cloudflare"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import * as Schedule from "effect/Schedule"
import { NonRetryableError } from "cloudflare:workflows"

class TerminalPolicyError extends NonRetryableError {
  readonly _tag = "TerminalPolicyError"
}

class EffectObservabilityProbeError extends Schema.TaggedError<EffectObservabilityProbeError>()("EffectObservabilityProbeError", { message: Schema.String }) {}

// Administrative probe, no Slack notification and no health denominator.
export const EffectObservabilityWorkflow = Cloudflare.workflowEntrypoint(() => {
  const action = CI.step("structured-logs", () => Effect.gen(function* () {
    const attempt = yield* CI.Attempt
    yield* Effect.logInfo("effect-wobs-probe", { attempt, metric: "diagnostic-only" })
    yield* Effect.logWarning("effect-wobs-warning")
    if (attempt === 1) return yield* new EffectObservabilityProbeError({ message: "effect-wobs-retry" })
    yield* Effect.logError(new Error("effect-wobs-handled-error"))
    return "logged"
  })).pipe(CI.retry({ times: 1, schedule: Schedule.spaced("1 second") }))
  return Promise.resolve(CI.workflow("effect-observability", () => action))
})

const terminal = CI.step("terminal-error", () => Effect.fail(new TerminalPolicyError("effect-wobs-terminal"))).pipe(CI.retry({ times: 10, schedule: Schedule.spaced("1 second") }))
export const EffectObservabilityTerminalWorkflow = Cloudflare.workflowEntrypoint(CI.workflow("effect-observability-terminal", () => terminal))
