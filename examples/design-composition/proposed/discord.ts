import type * as Layer from "effect/Layer"
import type { Notifier } from "./effect-ci.ts"

/**
 * Posts each run to a Discord channel webhook (host secret
 * `DISCORD_WEBHOOK_URL`). A webhook can't receive button clicks, so an
 * approval links to its page on the host instead.
 */
export declare const layer: Layer.Layer<Notifier>
