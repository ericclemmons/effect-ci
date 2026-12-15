import type * as Layer from "effect/Layer"
import type { Notifier } from "./effect-ci.ts"

/**
 * One GitHub check run per step on the pushed commit, through the host's
 * GitHub App. Approvals still go to whoever provides `CI.Approval`.
 */
export declare const checks: Layer.Layer<Notifier>
