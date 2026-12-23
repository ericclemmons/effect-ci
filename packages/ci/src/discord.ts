import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Redacted from "effect/Redacted"
import { Notifier, NotifierSecrets, NotifierUnavailable, runSummary, type NotifierLayer } from "./notify.ts"

/**
 * Posts each run to a Discord channel as one message that updates as steps
 * finish. `webhook` is the channel's webhook without its last part, such as
 * `https://discord.com/api/webhooks/123`. That last part is the host secret
 * `DISCORD_TOKEN`.
 */
export const layer = (options: { readonly webhook: string }): NotifierLayer => Layer.effect(Notifier, Effect.gen(function* () {
  const unavailable = (why: string) => new NotifierUnavailable({ message: `discord: ${why}, so this run does not post to Discord` })
  const webhook = options.webhook.replace(/\/$/, "")
  // Never echo it: with its last part it is the secret.
  if (!/\/webhooks\/\d+$/.test(webhook)) {
    return yield* unavailable("webhook ends with the webhook's number, as in https://discord.com/api/webhooks/123, and the part after it is the secret DISCORD_TOKEN")
  }
  const secrets = yield* NotifierSecrets
  const token = yield* secrets.resolve("DISCORD_TOKEN").pipe(
    Effect.filterOrFail((value) => Redacted.value(value) !== ""),
    Effect.mapError(() => unavailable("DISCORD_TOKEN is not set")),
  )
  const summary = runSummary()
  let messageId: string | undefined
  let posted: string | undefined

  return {
    id: "discord",
    notify: (event) => Effect.tryPromise(async () => {
      const content = summary.add(event).slice(0, 2000)
      if (content === posted) return
      const url = new URL(`${webhook}/${Redacted.value(token)}`)
      if (messageId) {
        url.pathname = `${url.pathname}/messages/${messageId}`
      } else {
        url.searchParams.set("wait", "true")
      }
      const response = await fetch(url, {
        method: messageId ? "PATCH" : "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ content, allowed_mentions: { parse: [] } }),
        signal: AbortSignal.timeout(10_000),
      })
      if (!response.ok) {
        // Never echo the URL: it is the secret.
        throw new Error(`Discord webhook failed: ${response.status}`)
      }
      posted = content
      const body = await response.json() as { readonly id?: string }
      if (!messageId && body.id) {
        messageId = body.id
      }
    }),
  }
}))
