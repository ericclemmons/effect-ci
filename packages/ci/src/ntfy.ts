import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Redacted from "effect/Redacted"
import { Notifier, NotifierSecrets, RunEvent, type NotifierLayer } from "./notify.ts"

/**
 * Pushes to your phone through ntfy (https://ntfy.sh, or your own server) when a
 * run waits for approval, and when it ends. An approval's Approve and Reject
 * buttons answer it with one tap. Reads an access token from the host secret
 * `NTFY_TOKEN` when the topic needs one.
 */
export const layer = (options: {
  readonly topic: string
  /** Default https://ntfy.sh */
  readonly server?: string
}): NotifierLayer => Layer.effect(Notifier, Effect.gen(function* () {
  const secrets = yield* NotifierSecrets
  const token = yield* secrets.resolve("NTFY_TOKEN").pipe(
    Effect.map((value) => Redacted.value(value) || undefined),
    Effect.orElseSucceed(() => undefined),
  )
  const server = (options.server ?? "https://ntfy.sh").replace(/\/$/, "")

  return {
    id: "ntfy",
    notify: (event) => Effect.tryPromise(async () => {
      const message = RunEvent.$match(event, {
        Started: () => undefined,
        StepStarted: () => undefined,
        StepFinished: () => undefined,
        ApprovalRequested: ({ workflow, title, summary, links }) => ({
          title: `⏸ ${workflow}: ${title}`,
          // ntfy needs a body: without a summary, the title.
          message: summary || title,
          priority: 4,
          ...(links ? {
            actions: [
              { action: "http", label: "Approve", url: `${links.approve}?via=ntfy`, method: "POST", clear: true },
              { action: "http", label: "Reject", url: `${links.reject}?via=ntfy`, method: "POST", clear: true },
            ],
          } : {}),
        }),
        ApprovalResolved: () => undefined,
        Finished: ({ workflow, conclusion }) => ({
          title: `${workflow}: ${conclusion === "success" ? "✓ passed" : "✗ failed"}`,
          message: conclusion === "success" ? "The run passed." : "The run failed.",
        }),
      })
      if (!message) {
        return
      }
      const response = await fetch(server, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({ topic: options.topic, ...message }),
        signal: AbortSignal.timeout(10_000),
      })
      if (!response.ok) {
        throw new Error(`ntfy publish failed: ${response.status}`)
      }
    }),
  }
}))
