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
  // Link buttons for each approval that waits; Slack opens them in the browser.
  const waiting = new Map<string, { readonly title: string; readonly approve: string; readonly reject: string }>()

  return {
    id: "slack",
    notify: (event) => Effect.tryPromise(async () => {
      const text = summary.add(event)
      if (event._tag === "ApprovalRequested" && event.links) {
        waiting.set(event.step, { title: event.title, ...event.links })
      }
      if (event._tag === "ApprovalResolved") {
        waiting.delete(event.step)
      }
      if (event._tag === "Finished") {
        waiting.clear()
      }
      const blocks = [
        { type: "section", text: { type: "mrkdwn", text: text.slice(0, 3000) } },
        ...[...waiting].map(([step, { title, approve, reject }]) => ({
          type: "actions",
          block_id: `approval:${step}`.slice(0, 255),
          elements: [
            { type: "button", text: { type: "plain_text", text: `Approve: ${title}`.slice(0, 75) }, style: "primary", url: `${approve}?via=slack` },
            { type: "button", text: { type: "plain_text", text: "Reject" }, style: "danger", url: `${reject}?via=slack` },
          ],
        })),
      ]
      const method = message ? "chat.update" : "chat.postMessage"
      const response = await fetch(`https://slack.com/api/${method}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${Redacted.value(token)}`,
          "content-type": "application/json; charset=utf-8",
        },
        body: JSON.stringify(message ? { ...message, text, blocks } : { channel: options.channel, text, blocks, unfurl_links: false }),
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
