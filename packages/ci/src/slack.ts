import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Redacted from "effect/Redacted"
import { isOwnQuestion, Notifier, NotifierSecrets, NotifierUnavailable, RunEvent, runSummary, type NotifierLayer } from "./notify.ts"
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
  // What is known to come, in order, and what only the run knew. A question is its own line, before the step that asks it.
  type Line = { readonly id: string; readonly label: string; readonly status: SlackCard.CardStatus }
  const lines: Array<Line> = []
  let last: string | undefined
  /** The list holds the whole run, so its progress can be counted. */
  let whole = false
  /** Changes the line `id`. A new one goes before `before`, or else before what is still to come. */
  const show = (id: string, label: string, status: SlackCard.CardStatus, before?: string): void => {
    const line: Line = { id, label, status }, at = lines.findIndex(each => each.id === id)
    if (at >= 0) { lines[at] = line; return }
    const next = lines.findIndex(each => each.id === before), ahead = next >= 0 ? next : lines.findIndex(each => each.status === "planned")
    lines.splice(ahead >= 0 ? ahead : lines.length, 0, line)
  }
  /** A question's line. The first one still to come with its title is this question. */
  const ask = (request: string, title: string, status: SlackCard.CardStatus, step: string, label = title): void => {
    const id = `approval:${request}`
    const ahead = lines.findIndex(line => line.id.startsWith("question:") && line.label === title && line.status === "planned")
    if (ahead >= 0 && !lines.some(line => line.id === id)) lines[ahead] = { id, label, status }
    else show(id, label, status, step)
  }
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
          whole = !!started.steps?.length && !started.moreSteps
          lines.push(...(started.steps ?? []).map((ahead, index): Line => "question" in ahead
            ? { id: `question:${index}`, label: ahead.question, status: "planned" }
            : { id: ahead.step, label: ahead.step, status: ahead.skipped ? "skipped" : "planned" }))
        },
        StepStarted: ({ step }) => {
          if (!isOwnQuestion(workflow, step)) show(step, step, "running")
        },
        StepFinished: ({ step, status }) => {
          if (isOwnQuestion(workflow, step)) return
          show(step, step, status === "passed" ? "complete" : status === "replayed" ? "reused" : status)
          last = step
        },
        ApprovalRequested: ({ step, request, title, summary, approveLabel, rejectLabel, links }) => {
          phase = "waiting"
          ask(request, title, "waiting", step)
          waiting.set(request, { step, title, summary, ...(approveLabel ? { approveLabel } : {}), ...(rejectLabel ? { rejectLabel } : {}), ...(links ? { links } : {}) })
        },
        ApprovalResolved: ({ step, request, title, decision, actor }) => {
          phase = decision === "approved" ? waiting.size > 1 ? "waiting" : "running" : "failure"
          ask(request, title, decision, step, `${title}${actor ? ` by ${actor}` : ""}`)
          last = `approval:${request}`
          waiting.delete(request)
        },
        Finished: ({ conclusion }) => {
          phase = conclusion
          waiting.clear()
          // What the run never came to.
          lines.forEach((line, index) => { if (line.status === "planned") lines[index] = { ...line, status: "skipped" } })
        },
      })
    },
    /** The summary message: progress, then where the run came from. */
    summary: () => {
      const current = [...waiting.values()][0]?.title ??
        lines.find(line => line.status === "failed" || line.status === "rejected")?.label ??
        lines.find(line => line.status === "running")?.label ??
        lines.find(line => line.id === last)?.label
      const title = SlackCard.statusTitle({ workflowId: workflow, phase, ...(current ? { current } : {}),
        done: lines.filter(line => SlackCard.finished.has(line.status)).length, ...(whole ? { total: lines.length } : {}) })
      return { text: title, blocks: SlackCard.summaryBlocks(title, SlackCard.sourceLinks(source)) }
    },
    /** The thread reply: the step list and the questions still waiting. None while nothing is known. */
    steps: () => {
      if (!lines.length) return undefined
      const blocks = [
        ...SlackCard.checklistBlocks(lines.map(({ label, status }, index) =>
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
