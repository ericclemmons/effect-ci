import * as Effect from "effect/Effect"
import * as Context from "effect/Context"
import type { StaticAssetReceipt } from "./static-assets-journal.ts"
export interface StaticAssetsService {
  readonly capture: Effect.Effect<string, unknown>
  readonly publish: (revision: string) => Effect.Effect<string, unknown>
  readonly verify: (revision: string) => Effect.Effect<StaticAssetReceipt, unknown>
}
/** Host provides the closed capability. No token, account, target or module input. */
export class StaticAssets extends Context.Service<StaticAssets, StaticAssetsService>()("@effect-ci-testbed/StaticAssets") {}

export class StaticAssetHostError extends Error {
  readonly _tag = "StaticAssetHostError"
}

/** Keep known host stages useful without reflecting arbitrary upstream/RPC errors. */
export function staticAssetHostError(error: unknown): StaticAssetHostError {
  const message = error instanceof Error ? Object.getOwnPropertyDescriptor(error, "message")?.value : undefined
  const stages = ["Static deployment allocation mismatch", "Static version identity mismatch", "Static version binding mismatch",
    "Static target deployment drift; no traffic write", "Static served asset unavailable", "Static serving policy mismatch",
    "Static served bytes mismatch", "Static served identity unavailable", "Static served identity mismatch",
    "Static publication requires reconciliation", "Static source read unavailable", "Static reconciliation identity mismatch",
    "Static compiler preparation failed", "Static build failed; no output authorized for publication",
    "Static build byte identity mismatch", "Static build provenance mismatch", "Immutable static source conflict",
    "Static publication already active", "Static source revision limit exceeded"]
  return new StaticAssetHostError(typeof message === "string" && (stages.includes(message) || /^Static Assets API unavailable(?: \(HTTP [1-5]\d\d\))?$/.test(message))
    ? message : "Static Assets host operation failed")
}
