import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Redacted from "effect/Redacted"
import { Notifier, NotifierSecrets, NotifierUnavailable, RunEvent, type NotifierLayer } from "./notify.ts"

/**
 * Posts to a Google Chat space through its incoming webhook, one thread per run:
 * a card when the run waits for approval, then each answer and the result.
 * Reads the webhook from the host secret `GOOGLE_CHAT_WEBHOOK_URL`.
 *
 * Webhook cards can only open links (button callbacks need a Chat app), so
 * Approve and Reject open the run's signed confirm page, where one tap answers.
 */
export const layer: NotifierLayer = Layer.effect(Notifier, Effect.gen(function* () {
  const secrets = yield* NotifierSecrets
  const webhook = yield* secrets.resolve("GOOGLE_CHAT_WEBHOOK_URL").pipe(
    Effect.filterOrFail((value) => Redacted.value(value) !== ""),
    Effect.mapError(() => new NotifierUnavailable({ message: "google-chat: GOOGLE_CHAT_WEBHOOK_URL is not set, so this run does not post to Google Chat" })),
  )
  const thread = `effect-ci-${crypto.randomUUID()}`
  const titles = new Map<string, string>()

  return {
    id: "google-chat",
    notify: (event) => Effect.tryPromise(async () => {
      const message = RunEvent.$match(event, {
        Started: () => undefined,
        StepStarted: () => undefined,
        StepFinished: () => undefined,
        ApprovalRequested: (request) => {
          titles.set(request.request, request.title)
          return approvalCard(request)
        },
        ApprovalResolved: ({ step, request, decision, actor }) => ({
          text: `${decision === "approved" ? "✓" : "✗"} ${titles.get(request) ?? step} ${decision}${actor ? ` by ${actor}` : ""}`,
        }),
        Finished: ({ workflow, conclusion }) => ({ text: `${workflow}: ${conclusion === "success" ? "✓ passed" : "✗ failed"}` }),
      })
      if (!message) {
        return
      }
      const url = new URL(Redacted.value(webhook))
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
