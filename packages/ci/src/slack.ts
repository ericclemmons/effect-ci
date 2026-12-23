import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Redacted from "effect/Redacted"
import { isOwnQuestion, Notifier, NotifierSecrets, NotifierUnavailable, RunEvent, type NotifierLayer } from "./notify.ts"
import * as SlackCard from "./slack-card.ts"

/**
 * Posts each run to a Slack channel as one message that updates in place: the
 * run's progress, repository@commit and dashboard, the step list, and the
 * question a run waits on with its buttons.
 * Reads the bot token from the secret `SLACK_BOT_TOKEN`; the bot needs
 * `chat:write` and must be in the channel.
 */
export const layer = (options: { readonly channel: string }): NotifierLayer => Layer.effect(Notifier, Effect.gen(function* () {
  const secrets = yield* NotifierSecrets
  const token = yield* secrets.resolve("SLACK_BOT_TOKEN").pipe(
    Effect.filterOrFail((value) => Redacted.value(value) !== ""),
    Effect.mapError(() => new NotifierUnavailable({ message: "slack: SLACK_BOT_TOKEN is not set, so this run does not post to Slack" })),
  )
  const card = runCard()
  let message: { readonly channel: string; readonly ts: string } | undefined
  let shown = ""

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

  return {
    id: "slack",
    notify: (event) => Effect.tryPromise(async () => {
      card.add(event)
      const content = card.message(), next = JSON.stringify(content)
      // Nothing is sent when it stays the same.
      if (next === shown) return
      if (message) await call("chat.update", { ...message, ...content })
      else {
        const posted = await call("chat.postMessage", { channel: options.channel, ...content, unfurl_links: false, unfurl_media: false })
        if (!posted.channel || !posted.ts) throw new Error("Slack chat.postMessage returned no message")
        message = { channel: posted.channel, ts: posted.ts }
      }
      shown = next
    }),
  }
}))

/** The most lines and questions one message shows: Slack takes at most 50 blocks. */
const mostLines = 15, mostQuestions = 10

/** The run as `RunEvent`s tell it, drawn as the shared Slack run card. */
const runCard = () => {
  let workflow = "Effect CI"
  let phase: SlackCard.CardPhase = "running"
  let source: SlackCard.CardSource = {}
  // What is known to come, in order, and what only the run knew. A question is its own line, before the step that asks it.
  type Line = { readonly id: string; readonly label: string; readonly status: SlackCard.CardStatus
    /** Skipped because the run ended first, not by the workflow. */
    readonly missed?: true }
  const lines: Array<Line> = []
  let last: string | undefined
  /** Whether the lines are the whole run: its text said so at the start, or it has ended. */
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

  /** The step list. A long one says in one line how many are done, and shows first what runs, waits or failed. */
  const list = (): ReadonlyArray<string> => {
    const all = lines.map((line, index) => ({ ...line, index, text: SlackCard.checklistLine(index, line.status, line.label,
      line.status === "waiting" || line.status === "running" && !waiting.size) }))
    if (all.length <= mostLines) return all.map(({ text }) => text)
    const open = all.filter(({ status }) => !SlackCard.finished.has(status) || status === "failed" || status === "rejected")
    const shown = [...open.filter(({ status }) => status !== "planned"), ...open.filter(({ status }) => status === "planned")].slice(0, mostLines)
    const done = all.length - open.length, more = open.length - shown.length
    return [...(done ? [`${SlackCard.symbols.complete} ${done} done`] : []),
      ...shown.sort((a, b) => a.index - b.index).map(({ text }) => text), ...(more ? [`${SlackCard.symbols.planned} ${more} more`] : [])]
  }

  return {
    add: (event: RunEvent): void => {
      RunEvent.$match(event, {
        Started: (started) => {
          workflow = started.workflow
          source = { ...(started.repository ? { repository: started.repository } : {}),
            ...(started.revision ? { revision: started.revision } : {}), ...(started.url ? { detailsUrl: started.url } : {}) }
          whole = started.steps !== undefined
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
          if (status !== "skipped") last = step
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
          whole = true
          waiting.clear()
          // What the run never came to.
          lines.forEach((line, index) => { if (line.status === "planned") lines[index] = { ...line, status: "skipped", missed: true } })
        },
      })
    },
    message: () => {
      const current = [...waiting.values()][0]?.title ??
        lines.find(line => line.status === "failed" || line.status === "rejected")?.label ??
        lines.find(line => line.status === "running")?.label ??
        lines.find(line => line.id === last)?.label
      const title = SlackCard.statusTitle({ workflowId: workflow, phase, ...(current ? { current } : {}),
        done: lines.filter(({ status }) => status !== "skipped" && SlackCard.finished.has(status)).length,
        ...(whole ? { total: lines.filter(({ status, missed }) => status !== "skipped" || missed).length } : {}) })
      return { text: title, blocks: [
        ...SlackCard.summaryBlocks(title, SlackCard.sourceLinks(source)),
        ...(lines.length ? SlackCard.checklistBlocks(list()) : []),
        ...[...waiting.values()].slice(0, mostQuestions).flatMap(request => SlackCard.approvalBlocks(request, request.links ? [
          { type: "button", text: { type: "plain_text", text: (request.approveLabel ?? "Approve").slice(0, 75) }, style: "primary", url: `${request.links.approve}?via=slack` },
          { type: "button", text: { type: "plain_text", text: (request.rejectLabel ?? "Reject").slice(0, 75) }, style: "danger", url: `${request.links.reject}?via=slack` },
        ] : [], `approval:${request.step}`)),
      ] }
    },
  }
}
