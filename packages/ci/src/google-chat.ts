import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Redacted from "effect/Redacted"
import { Notifier, NotifierSecrets, NotifierUnavailable, RunEvent, type NotifierLayer } from "./notify.ts"

/**
 * Posts to a Google Chat space through its incoming webhook, one thread per run:
 * a card when the run waits for approval, then each answer and the result.
 * `webhook` is the space's webhook without `&token=…`. That token is the
 * secret `GOOGLE_CHAT_TOKEN`.
 *
 * Webhook cards can only open links (button callbacks need a Chat app), so
 * Approve and Reject open the run's signed confirm page, where one tap answers.
 */
export const layer = (options: { readonly webhook: string }): NotifierLayer => Layer.effect(Notifier, Effect.gen(function* () {
  const unavailable = (why: string) => new NotifierUnavailable({ message: `google-chat: ${why}, so this run does not post to Google Chat` })
  // Never echo it: with its token it is the secret.
  if (!URL.canParse(options.webhook) || new URL(options.webhook).searchParams.has("token")) {
    return yield* unavailable("webhook is the space's webhook address without &token=…, and that token is the secret GOOGLE_CHAT_TOKEN")
  }
  const secrets = yield* NotifierSecrets
  const token = yield* secrets.resolve("GOOGLE_CHAT_TOKEN").pipe(
    Effect.filterOrFail((value) => Redacted.value(value) !== ""),
    Effect.mapError(() => unavailable("GOOGLE_CHAT_TOKEN is not set")),
  )
  const thread = `effect-ci-${crypto.randomUUID()}`

  return {
    id: "google-chat",
    notify: (event) => Effect.tryPromise(async () => {
      const message = RunEvent.$match(event, {
        Started: () => undefined,
        StepStarted: () => undefined,
        StepFinished: () => undefined,
        ApprovalRequested: approvalCard,
        ApprovalResolved: ({ title, decision, actor }) => ({
          text: `${decision === "approved" ? "✓" : "✗"} ${title} ${decision}${actor ? ` by ${actor}` : ""}`,
        }),
        Finished: ({ workflow, conclusion }) => ({ text: `${workflow}: ${conclusion === "success" ? "✓ passed" : "✗ failed"}` }),
      })
      if (!message) {
        return
      }
      const url = new URL(options.webhook)
      // Copied from the address, it may be encoded already.
      const copied = Redacted.value(token)
      url.searchParams.set("token", /%[0-9a-f]{2}/i.test(copied) ? decodeURIComponent(copied) : copied)
      url.searchParams.set("messageReplyOption", "REPLY_MESSAGE_FALLBACK_TO_NEW_THREAD")
      const response = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json; charset=UTF-8" },
        body: JSON.stringify({ ...message, thread: { threadKey: thread } }),
        signal: AbortSignal.timeout(10_000),
      })
      if (!response.ok) {
        // Never echo the URL: it is the secret.
        throw new Error(`Google Chat webhook failed: ${response.status}`)
      }
    }),
  }
}))

const approvalCard = (request: Extract<RunEvent, { readonly _tag: "ApprovalRequested" }>) => ({
  text: `⏸ ${request.workflow}: ${request.title}`,
  cardsV2: [{
    cardId: "approval",
    card: {
      header: { title: request.title, subtitle: `${request.workflow} · ${request.step}` },
      sections: [{
        widgets: [
          ...(request.summary ? [{ textParagraph: { text: request.summary } }] : []),
          ...(request.links ? [{
            buttonList: {
              buttons: [
                { text: "Approve", type: "FILLED", onClick: { openLink: { url: `${request.links.approve}?via=google-chat` } } },
                { text: "Reject", type: "OUTLINED", onClick: { openLink: { url: `${request.links.reject}?via=google-chat` } } },
              ],
            },
          }] : []),
        ],
      }],
    },
  }],
})
