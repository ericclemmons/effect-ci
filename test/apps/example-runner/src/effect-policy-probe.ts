import * as CI from "@effect-ci/ci"
import * as Effect from "effect/Effect"
import { NonRetryableError } from "cloudflare:workflows"
import { slow } from "../../../../examples/execution-policy/.agents/ci/actions.ts"

class TerminalPolicyError extends NonRetryableError {
  readonly _tag = "TerminalPolicyError"
}

class EffectPolicyProbeError extends Error {
  readonly _tag = "EffectPolicyProbeError"
}

const exhausted = CI.step<void>("exhausted", () => Effect.fail(new EffectPolicyProbeError("expected-effect-exhaustion")), {
  retries: { limit: 2, delay: 0, backoff: "constant" },
})
const rejected = CI.step<void>("non-retryable", () => Effect.fail(new TerminalPolicyError("expected-terminal-policy-error")), {
  retries: { limit: 10, delay: 0, backoff: "constant" },
})

export const timeoutProbe = CI.workflow("effect-timeout", function* () { yield* slow })
export const exhaustionProbe = CI.workflow("effect-exhaustion", function* () { yield* exhausted })
export const nonRetryableProbe = CI.workflow("effect-terminal", function* () { yield* rejected })
