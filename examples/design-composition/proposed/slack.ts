import type * as Layer from "effect/Layer"
import type { Approval, Notifier } from "./effect-ci.ts"

/**
 * Posts each run as one Slack message that updates in place, and answers
 * approvals with Approve and Reject buttons. Reads the host secret
 * `SLACK_BOT_TOKEN`. Buttons need the host's Slack interactivity URL; a local
 * run still posts, and the terminal answers.
 */
export declare const layer: (options: { readonly channel: string }) => Layer.Layer<Notifier | Approval>
