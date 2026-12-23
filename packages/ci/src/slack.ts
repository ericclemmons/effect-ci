import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Redacted from "effect/Redacted"
import { Notifier, NotifierSecrets, NotifierUnavailable, RunEvent, runSummary, type NotifierLayer } from "./notify.ts"
import * as SlackCard from "./slack-card.ts"

/**
 * Posts each run to a Slack channel as the hosted app's run card: a summary
 * message with the run's progress, repository@commit and dashboard, and one
 * thread reply with the step list and approval buttons. Both update in place.
 * Reads the bot token from the host secret `SLACK_BOT_TOKEN`; the bot needs
 * `chat:write` and must be in the channel.
 */
export const layer = (options: { readonly channel: string }): NotifierLayer => Layer.effect(Notifier, Effect.gen(function* () {
  const secrets = yield* NotifierSecrets
  const token = yield* secrets.resolve("SLACK_BOT_TOKEN").pipe(
    Effect.filterOrFail((value) => Redacted.value(value) !== ""),
    Effect.mapError(() => new NotifierUnavailable({ message: "slack: SLACK_BOT_TOKEN is not set, so this run does not post to Slack" })),
  )
  const card = runCard()
  let root: { readonly channel: string; readonly ts: string } | undefined
  let reply: string | undefined

  const call = async (method: "chat.postMessage" | "chat.update", body: Record<string, unknown>) => {
    const response = await fetch(`https://slack.com/api/${method}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${Redacted.value(token)}`,
        "content-type": "application/json; charset=utf-8",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    })
    const result = await response.json() as { readonly ok?: boolean; readonly channel?: string; readonly ts?: string; readonly error?: string }
    if (result.ok !== true) throw new Error(`Slack ${method} failed: ${result.error ?? response.status}`)
    return result
  }

  // What each message shows, by its `ts`: nothing is sent when it stays the same.
  const shown = new Map<string, string>()
  const update = async (message: { readonly channel: string; readonly ts: string }, content: Record<string, unknown>) => {
    if (shown.get(message.ts) === JSON.stringify(content)) return
    await call("chat.update", { ...message, ...content })
    shown.set(message.ts, JSON.stringify(content))
  }
  const answer = async (message: { readonly channel: string; readonly ts: string }, steps: Record<string, unknown>) => {
    const posted = await call("chat.postMessage", { channel: message.channel, thread_ts: message.ts, reply_broadcast: false, ...steps,
      unfurl_links: false, unfurl_media: false })
    if (!posted.ts) throw new Error("Slack chat.postMessage returned no reply")
    reply = posted.ts
    shown.set(reply, JSON.stringify(steps))
  }

  return {
    id: "slack",
    notify: (event) => Effect.tryPromise(async () => {
      card.add(event)
      const summary = card.summary(), steps = card.steps()
      const known = root
      // Both at once: the run waits for this.
      if (known) return void await Promise.all([
        update(known, summary),
        ...(steps ? [reply ? update({ channel: known.channel, ts: reply }, steps) : answer(known, steps)] : []),
      ])
      const posted = await call("chat.postMessage", { channel: options.channel, ...summary, unfurl_links: false, unfurl_media: false })
      if (!posted.channel || !posted.ts) throw new Error("Slack chat.postMessage returned no message")
      root = { channel: posted.channel, ts: posted.ts }
      shown.set(root.ts, JSON.stringify(summary))
      if (steps) await answer(root, steps)
    }),
  }
}))

/** The run as `RunEvent`s tell it, drawn as the shared Slack run card. */
const runCard = () => {
  const text = runSummary()
  let latest = ""
  let workflow = "Effect CI"
  let phase: SlackCard.CardPhase = "running"
  let source: SlackCard.CardSource = {}
  // The plan's steps in its order, then what only the run knew. A question is its own line, before the step that asks it.
  const lines = new Map<string, { readonly label: string; status: SlackCard.CardStatus }>()
  let last: string | undefined
  let planned = false
  /** Steps that only ask: their question is the line. */
  const gates = new Set<string>()
  // Link buttons for each approval that waits; Slack opens them in the browser.
  const waiting = new Map<string, { readonly step: string; readonly title: string; readonly summary: string; readonly approveLabel?: string; readonly rejectLabel?: string; readonly links?: { readonly approve: string; readonly reject: string } }>()

  return {
    add: (event: RunEvent): void => {
      latest = text.add(event)
      RunEvent.$match(event, {
        Started: (started) => {
          workflow = started.workflow
          source = { ...(started.repository ? { repository: started.repository } : {}),
            ...(started.revision ? { revision: started.revision } : {}), ...(started.url ? { detailsUrl: started.url } : {}) }
          planned = !!started.steps?.length
          for (const { step, approvals, onlyAsks, skipped } of started.steps ?? []) {
            for (const { request, title } of approvals) lines.set(`approval:${request}`, { label: title, status: "planned" })
            if (onlyAsks) gates.add(step)
            else lines.set(step, { label: step, status: skipped ? "skipped" : "planned" })
          }
        },
        StepStarted: ({ step }) => {
          if (!gates.has(step)) lines.set(step, { label: step, status: "running" })
        },
        StepFinished: ({ step, status }) => {
          if (gates.has(step)) return
          lines.set(step, { label: step, status: status === "passed" ? "complete" : status === "replayed" ? "reused" : status })
          last = step
        },
        ApprovalRequested: ({ step, request, title, summary, approveLabel, rejectLabel, links }) => {
          phase = "waiting"
          lines.set(`approval:${request}`, { label: title, status: "waiting" })
          waiting.set(request, { step, title, summary, ...(approveLabel ? { approveLabel } : {}), ...(rejectLabel ? { rejectLabel } : {}), ...(links ? { links } : {}) })
        },
        ApprovalResolved: ({ step, request, decision, actor }) => {
          phase = decision === "approved" ? waiting.size > 1 ? "waiting" : "running" : "failure"
          const line = lines.get(`approval:${request}`)
          lines.set(`approval:${request}`, { label: `${line?.label ?? step}${actor ? ` by ${actor}` : ""}`, status: decision })
          last = `approval:${request}`
          waiting.delete(request)
        },
        Finished: ({ conclusion }) => {
          phase = conclusion
          waiting.clear()
          // What the run never came to.
          for (const line of lines.values()) if (line.status === "planned") line.status = "skipped"
        },
      })
    },
    /** The summary message: progress, then where the run came from. */
    summary: () => {
      const entries = [...lines.values()]
      const current = [...waiting.values()][0]?.title ??
        entries.find(line => line.status === "failed" || line.status === "rejected")?.label ??
        entries.find(line => line.status === "running")?.label ??
        (last ? lines.get(last)?.label : undefined)
      const title = SlackCard.statusTitle({ workflowId: workflow, phase, ...(current ? { current } : {}),
        done: entries.filter(line => SlackCard.finished.has(line.status)).length, ...(planned ? { total: lines.size } : {}) })
      return { text: title, blocks: SlackCard.summaryBlocks(title, SlackCard.sourceLinks(source)) }
    },
    /** The thread reply: the step list and the questions still waiting. None before the first step, when there is no plan. */
    steps: () => {
      if (!lines.size) return undefined
      const blocks = [
        ...SlackCard.checklistBlocks([...lines.values()].map(({ label, status }, index) =>
          SlackCard.checklistLine(index, status, label, status === "waiting" || status === "running" && !waiting.size))),
        ...[...waiting.values()].flatMap(request => SlackCard.approvalBlocks(request, request.links ? [
          { type: "button", text: { type: "plain_text", text: (request.approveLabel ?? "Approve").slice(0, 75) }, style: "primary", url: `${request.links.approve}?via=slack` },
          { type: "button", text: { type: "plain_text", text: (request.rejectLabel ?? "Reject").slice(0, 75) }, style: "danger", url: `${request.links.reject}?via=slack` },
        ] : [], `approval:${request.step}`)),
      ]
      return { text: latest, blocks }
    },
  }
}
