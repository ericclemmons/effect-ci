import * as CI from "@effect-ci/ci"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { NonRetryableError } from "cloudflare:workflows"
import { slow } from "../../../../examples/execution-policy/.agents/ci/actions.ts"

class TerminalPolicyError extends NonRetryableError {
  readonly _tag = "TerminalPolicyError"
}

class EffectPolicyProbeError extends Schema.TaggedError<EffectPolicyProbeError>()("EffectPolicyProbeError", { message: Schema.String }) {}

const exhausted = CI.step("exhausted", () => Effect.fail(new EffectPolicyProbeError({ message: "expected-effect-exhaustion" }))).pipe(CI.retry({ times: 2 }))
const rejected = CI.step("non-retryable", () => Effect.fail(new TerminalPolicyError("expected-terminal-policy-error"))).pipe(CI.retry({ times: 10 }))

export const timeoutProbe = CI.workflow("effect-timeout", function* () { yield* slow })
export const exhaustionProbe = CI.workflow("effect-exhaustion", function* () { yield* exhausted })
export const nonRetryableProbe = CI.workflow("effect-terminal", function* () { yield* rejected })
