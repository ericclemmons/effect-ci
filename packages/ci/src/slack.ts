import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Redacted from "effect/Redacted"
import { Notifier, NotifierSecrets, NotifierUnavailable, runSummary, type NotifierLayer } from "./notify.ts"

/**
 * Posts each run to a Slack channel as one message that updates as steps
 * finish. Reads the bot token from the host secret `SLACK_BOT_TOKEN`; the bot
 * needs `chat:write` and must be in the channel.
 */
export const layer = (options: { readonly channel: string }): NotifierLayer => Layer.effect(Notifier, Effect.gen(function* () {
  const secrets = yield* NotifierSecrets
  const token = yield* secrets.resolve("SLACK_BOT_TOKEN").pipe(
    Effect.filterOrFail((value) => Redacted.value(value) !== ""),
    Effect.mapError(() => new NotifierUnavailable({ message: "slack: SLACK_BOT_TOKEN is not set, so this run does not post to Slack" })),
  )
  const summary = runSummary()
  let message: { readonly channel: string; readonly ts: string } | undefined

  return {
    id: "slack",
    notify: (event) => Effect.tryPromise(async () => {
      const text = summary.add(event)
      const method = message ? "chat.update" : "chat.postMessage"
      const response = await fetch(`https://slack.com/api/${method}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${Redacted.value(token)}`,
          "content-type": "application/json; charset=utf-8",
        },
        body: JSON.stringify(message ? { ...message, text } : { channel: options.channel, text, unfurl_links: false }),
        signal: AbortSignal.timeout(10_000),
      })
      const body = await response.json() as { readonly ok?: boolean; readonly channel?: string; readonly ts?: string; readonly error?: string }
      if (body.ok !== true) {
        throw new Error(`Slack ${method} failed: ${body.error ?? response.status}`)
      }
      if (!message && body.channel && body.ts) {
        message = { channel: body.channel, ts: body.ts }
      }
    }),
  }
}))
