import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Redacted from "effect/Redacted"
import { Notifier, NotifierSecrets, NotifierUnavailable, runSummary, type NotifierLayer } from "./notify.ts"

/**
 * Posts each run to a Discord channel as one message that updates as steps
 * finish. Reads the channel webhook from the host secret `DISCORD_WEBHOOK_URL`.
 */
export const layer: NotifierLayer = Layer.effect(Notifier, Effect.gen(function* () {
  const secrets = yield* NotifierSecrets
  const webhook = yield* secrets.resolve("DISCORD_WEBHOOK_URL").pipe(
    Effect.filterOrFail((value) => Redacted.value(value) !== ""),
    Effect.mapError(() => new NotifierUnavailable({ message: "discord: DISCORD_WEBHOOK_URL is not set, so this run does not post to Discord" })),
  )
  const summary = runSummary()
  let messageId: string | undefined
  let posted: string | undefined

  return {
    id: "discord",
    notify: (event) => Effect.tryPromise(async () => {
      const content = summary.add(event).slice(0, 2000)
      if (content === posted) return
      const url = new URL(Redacted.value(webhook))
      if (messageId) {
        url.pathname = `${url.pathname.replace(/\/$/, "")}/messages/${messageId}`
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
