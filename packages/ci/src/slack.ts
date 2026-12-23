import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Redacted from "effect/Redacted"
import { isOwnQuestion, Notifier, NotifierSecrets, NotifierUnavailable, RunEvent, type NotifierLayer } from "./notify.ts"
import * as SlackCard from "./slack-card.ts"

/**
 * Posts each run to a Slack channel as one message that updates in place: the
 * run's progress, repository@commit and dashboard, the steps that run or failed,
 * and the question a run waits on with its buttons. An update makes no sound, so
 * each question also gets one short message of its own.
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

  const call = async (method: "chat.postMessage" | "chat.update" | "chat.getPermalink", body: Record<string, unknown>) => {
    const authorization = `Bearer ${Redacted.value(token)}`
    const response = method === "chat.getPermalink"
      ? await fetch(`https://slack.com/api/${method}?${new URLSearchParams(body as Record<string, string>)}`, { headers: { authorization }, signal: AbortSignal.timeout(5_000) })
      : await fetch(`https://slack.com/api/${method}`, {
        method: "POST",
        headers: { authorization, "content-type": "application/json; charset=utf-8" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(10_000),
      })
    const result = await response.json() as { readonly ok?: boolean; readonly channel?: string; readonly ts?: string; readonly permalink?: string; readonly error?: string }
    if (result.ok !== true) throw new Error(`Slack ${method} failed: ${result.error ?? response.status}`)
    return result
  }

  const show = async () => {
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
  }

  // The questions' own messages, by request, until each is answered.
  const rung = new Map<string, { readonly channel: string; readonly ts: string; readonly title: string }>()
  const ring = async ({ request, title, workflow }: { readonly request: string; readonly title: string; readonly workflow: string }) => {
    if (!message || rung.has(request)) return
    const { permalink } = await call("chat.getPermalink", { channel: message.channel, message_ts: message.ts }).catch(() => ({ permalink: undefined }))
    const posted = await call("chat.postMessage", { channel: message.channel, unfurl_links: false, unfurl_media: false,
      text: `${SlackCard.symbols.waiting} *${SlackCard.escape(title)}* waits for your answer: ${SlackCard.link(SlackCard.safeUrl(permalink), workflow)}` })
    if (posted.channel && posted.ts) rung.set(request, { channel: posted.channel, ts: posted.ts, title })
  }
  const answered = async (request: string, status: "approved" | "rejected" | "skipped", actor?: string) => {
    const asked = rung.get(request)
    if (!asked) return
    rung.delete(request)
    await call("chat.update", { channel: asked.channel, ts: asked.ts,
      text: SlackCard.escape(`${SlackCard.symbols[status]} ${asked.title} — ${status === "skipped" ? "not answered, the run ended" : status}${actor ? ` by ${actor}` : ""}`) })
  }
  // These are extra, one after the other: one that fails or hangs holds up neither the question nor the run's own message.
  let extras: Promise<unknown> = Promise.resolve()
  const extra = (work: () => Promise<unknown>) => { extras = extras.then(work).catch(() => undefined) }

  return {
    id: "slack",
    notify: (event) => Effect.tryPromise(async () => {
      card.add(event)
      if (RunEvent.$is("ApprovalRequested")(event)) extra(() => ring(event))
      if (RunEvent.$is("ApprovalResolved")(event)) extra(() => answered(event.request, event.decision, event.actor))
      if (!RunEvent.$is("Finished")(event)) return await show()
      extra(() => Promise.all([...rung.keys()].map(request => answered(request, "skipped"))))
      await Promise.all([show(), extras])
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
  // What is known to come, and what only the run knew. A question is its own line.
  type Line = { readonly id: string; readonly label: string; readonly status: SlackCard.CardStatus
    /** Skipped because the run ended first, not by the workflow. */
    readonly missed?: true }
  const lines: Array<Line> = []
  let last: string | undefined
  /** Whether the lines are the whole run: its text said so at the start, or it has ended. */
  let whole = false
  const show = (id: string, label: string, status: SlackCard.CardStatus): void => {
    const line: Line = { id, label, status }, at = lines.findIndex(each => each.id === id)
    if (at >= 0) lines[at] = line
    else lines.push(line)
  }
  /** A question's line. The first one still to come with its title is this question. */
  const ask = (request: string, title: string, status: SlackCard.CardStatus, label = title): void => {
    const id = `approval:${request}`
    const ahead = lines.findIndex(line => line.id.startsWith("question:") && line.label === title && line.status === "planned")
    if (ahead >= 0 && !lines.some(line => line.id === id)) lines[ahead] = { id, label, status }
    else show(id, label, status)
  }
  // Link buttons for each approval that waits; Slack opens them in the browser.
  const waiting = new Map<string, { readonly title: string; readonly summary: string; readonly approveLabel?: string; readonly rejectLabel?: string; readonly links?: { readonly approve: string; readonly reject: string } }>()

  /** Only what runs or failed: a waiting question shows below with its buttons, the bar counts the rest, and the dashboard has every step. */
  const list = (): ReadonlyArray<string> => {
    const open = lines.filter(({ status }) => status === "running" || status === "failed" || status === "rejected")
      .map(({ status, label }) => SlackCard.stepLine(status, label, status === "running" && !waiting.size))
    return open.length > mostLines ? [...open.slice(0, mostLines), `${open.length - mostLines} more`] : open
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
        ApprovalRequested: ({ request, title, summary, approveLabel, rejectLabel, links }) => {
          phase = "waiting"
          ask(request, title, "waiting")
          waiting.set(request, { title, summary, ...(approveLabel ? { approveLabel } : {}), ...(rejectLabel ? { rejectLabel } : {}), ...(links ? { links } : {}) })
        },
        ApprovalResolved: ({ request, title, decision, actor }) => {
          phase = decision === "approved" ? waiting.size > 1 ? "waiting" : "running" : "failure"
          ask(request, title, decision, `${title}${actor ? ` by ${actor}` : ""}`)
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
      const open = list()
      return { text: title, blocks: [
        ...SlackCard.summaryBlocks(title, SlackCard.sourceLinks(source)),
        ...(open.length ? SlackCard.checklistBlocks(open) : []),
        ...[...waiting.values()].slice(0, mostQuestions).flatMap(request => SlackCard.approvalBlocks(request, request.links ? [
          { type: "button", text: { type: "plain_text", text: (request.approveLabel ?? "Approve").slice(0, 75) }, style: "primary", url: `${request.links.approve}?via=slack` },
          { type: "button", text: { type: "plain_text", text: (request.rejectLabel ?? "Reject").slice(0, 75) }, style: "danger", url: `${request.links.reject}?via=slack` },
        ] : [])),
        ...(waiting.size > mostQuestions ? SlackCard.checklistBlocks([`${waiting.size - mostQuestions} more`]) : []),
      ] }
    },
  }
}
