import * as Data from "effect/Data"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Redacted from "effect/Redacted"
import { Notifier, NotifierSecrets, NotifierUnavailable, RunEvent, type NotifierLayer } from "./notify.ts"
import * as SlackCard from "./slack-card.ts"
import { slackChannel } from "./uncached.ts"

/**
 * Posts each run to a Slack channel as one message that updates in place: the
 * run's progress, repository@commit and dashboard, and while it waits for an
 * answer the question with its buttons. Its thread gets a reply as each step
 * finishes, with its time.
 * Reads the bot token from the secret `SLACK_BOT_TOKEN`; the bot needs
 * `chat:write` and must be in the channel.
 * A push to your own host posts one message for each question instead, with a button to the run's page.
 */
export const layer = (options: { readonly channel: string }): NotifierLayer => Object.assign(Layer.effect(Notifier, Effect.gen(function* () {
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
      headers: { authorization: `Bearer ${Redacted.value(token)}`, "content-type": "application/json; charset=utf-8" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    })
    const result = await response.json() as { readonly ok?: boolean; readonly channel?: string; readonly ts?: string; readonly error?: string }
    if (result.ok !== true) throw new SlackRefused({ message: `Slack ${method} failed: ${result.error ?? response.status}`,
      ...(result.error === "ratelimited" ? { retryMs: Number(response.headers.get("retry-after") ?? 1) * 1000 } : {}) })
    return result
  }

  /** Whether Slack kept refusing: then nothing waits for it, until it takes a message again. */
  let refusing = false
  /** Asked too often, Slack took nothing: the same is sent again, at most 3 times. A lost answer isn't, as that could double a message. */
  const send = async (...request: Parameters<typeof call>) => {
    for (let tries = 0; ; tries++) {
      try {
        const taken = await call(...request)
        refusing = false
        return taken
      } catch (error) {
        const wait = throttled(error)
        if (wait === undefined) throw error
        if (refusing || wait > 5000 || tries === 3) {
          refusing = true
          throw error
        }
        await new Promise(resolve => setTimeout(resolve, wait))
      }
    }
  }

  const show = async () => {
    const content = card.message(), next = JSON.stringify(content)
    // Nothing is sent when it stays the same.
    if (next === shown) return
    if (message) await send("chat.update", { ...message, ...content })
    else {
      const posted = await send("chat.postMessage", { channel: options.channel, ...content, unfurl_links: false, unfurl_media: false })
      if (!posted.channel || !posted.ts) throw new Error("Slack chat.postMessage returned no message")
      message = { channel: posted.channel, ts: posted.ts }
    }
    shown = next
  }

  // One reply per finished step. Those that finish while a reply is on its way share the next one: Slack takes about one
  // message a second in a channel, and a run never waits for its thread.
  const ended: Array<string> = []
  let replying: Promise<void> | undefined
  const reply = async ({ channel, ts }: NonNullable<typeof message>) => {
    while (ended.length) {
      let count = 1
      while (count < ended.length && ended.slice(0, count + 1).join("\n").length <= 3000) count++
      const text = ended.slice(0, count).join("\n")
      // A reply Slack refuses is left out: the run's message says how it goes.
      await send("chat.postMessage", { channel, thread_ts: ts, text, unfurl_links: false, unfurl_media: false }).catch(() => undefined)
      ended.splice(0, count)
    }
    replying = undefined
  }

  return {
    id: "slack",
    notify: (event) => Effect.tryPromise(async () => {
      card.add(event)
      const line = endedLine(event)
      if (line) ended.push(SlackCard.escape(line.slice(0, 500)))
      // No later event makes up for the last one, or for a question: then nothing happens until somebody answers.
      if (RunEvent.$is("Finished")(event) || RunEvent.$is("ApprovalRequested")(event)) refusing = false
      try {
        await show()
      } catch (error) {
        // Still asked too often: the next event shows the run as it is then.
        if (throttled(error) === undefined || RunEvent.$is("Finished")(event)) throw error
      }
      if (message && ended.length) replying ??= reply(message)
      if (RunEvent.$is("Finished")(event)) await replying
    }),
  }
})), { [slackChannel]: options.channel })

class SlackRefused extends Data.TaggedError("SlackRefused")<{
  readonly message: string
  /** Slack was asked too often: when it takes the same again. */
  readonly retryMs?: number
}> {}

const throttled = (error: unknown) => error instanceof SlackRefused ? error.retryMs : undefined

/** The most questions one message shows: Slack takes at most 50 blocks. */
const mostQuestions = 10

const time = (ms: number): string => {
  const seconds = Math.round(ms / 1000)
  return seconds < 60 ? `${seconds}s` : seconds < 3600 ? `${Math.floor(seconds / 60)}m ${seconds % 60}s` : `${Math.floor(seconds / 3600)}h ${Math.floor(seconds / 60) % 60}m`
}

/** `✓ install · 31s`: what a step that ended, or a question somebody answered, adds to the thread. */
const endedLine = (event: RunEvent): string | undefined => {
  if (RunEvent.$is("ApprovalResolved")(event))
    return `${SlackCard.plainSymbols[event.decision]} ${event.title} · ${event.decision}${event.actor ? ` by ${event.actor}` : ""}`
  if (!RunEvent.$is("StepFinished")(event) || event.status === "skipped" || SlackCard.isOwnQuestion(event.workflow, event.step)) return undefined
  const took = event.status === "replayed" ? "cached" : event.durationMs === undefined ? "" : time(event.durationMs)
  return `${SlackCard.plainSymbols[event.status === "failed" ? "failed" : "complete"]} ${event.step}${took ? ` · ${took}` : ""}`
}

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
  const ask = (request: string, title: string, status: SlackCard.CardStatus): void => {
    const id = `approval:${request}`
    const ahead = lines.findIndex(line => line.id.startsWith("question:") && line.label === title && line.status === "planned")
    if (ahead >= 0 && !lines.some(line => line.id === id)) lines[ahead] = { id, label: title, status }
    else show(id, title, status)
  }
  // Link buttons for each approval that waits; Slack opens them in the browser.
  const waiting = new Map<string, { readonly title: string; readonly summary: string; readonly approveLabel?: string; readonly rejectLabel?: string; readonly links?: { readonly approve: string; readonly reject: string } }>()

  /** The project: `CI.on` names every workflow "ci", which says nothing in a channel that several share. */
  const app = () => workflow === "ci" ? source.repository?.replace(/\/+$|\.git$/g, "").split(/[/:]/).at(-1) || workflow : workflow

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
          if (!SlackCard.isOwnQuestion(workflow, step)) show(step, step, "running")
        },
        StepFinished: ({ step, status }) => {
          if (SlackCard.isOwnQuestion(workflow, step)) return
          show(step, step, status === "passed" ? "complete" : status === "replayed" ? "reused" : status)
          if (status !== "skipped") last = step
        },
        ApprovalRequested: ({ request, title, summary, approveLabel, rejectLabel, links }) => {
          phase = "waiting"
          ask(request, title, "waiting")
          waiting.set(request, { title, summary, ...(approveLabel ? { approveLabel } : {}), ...(rejectLabel ? { rejectLabel } : {}), ...(links ? { links } : {}) })
        },
        ApprovalResolved: ({ request, title, decision }) => {
          phase = decision === "approved" ? waiting.size > 1 ? "waiting" : "running" : "failure"
          ask(request, title, decision)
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
      const title = SlackCard.statusTitle({ workflowId: app(), phase, ...(current ? { current } : {}),
        done: lines.filter(({ status }) => status !== "skipped" && SlackCard.finished.has(status)).length,
        ...(whole ? { total: lines.filter(({ status, missed }) => status !== "skipped" || missed).length } : {}) })
      return { text: title, blocks: [
        ...SlackCard.summaryBlocks(title, SlackCard.sourceLinks(source)),
        ...[...waiting.values()].slice(0, mostQuestions).flatMap(request => SlackCard.approvalBlocks(request, request.links ? [
          { type: "button", text: { type: "plain_text", text: (request.approveLabel ?? "Approve").slice(0, 75) }, style: "primary", url: `${request.links.approve}?via=slack` },
          { type: "button", text: { type: "plain_text", text: (request.rejectLabel ?? "Reject").slice(0, 75) }, style: "danger", url: `${request.links.reject}?via=slack` },
        ] : [])),
        ...(waiting.size > mostQuestions ? SlackCard.checklistBlocks([`${waiting.size - mostQuestions} more`]) : []),
      ] }
    },
  }
}
