// The Slack run card both Slack integrations draw: the run's progress and where
// it came from, the step list and any approval buttons. `effect-ci/slack` puts them in
// one message; the hosted GitHub app (packages/github-cloudflare/src/run-card.ts) puts
// the list and the buttons in a thread reply.

export type SlackBlock = Readonly<Record<string, unknown>>
export type CardPhase = "running" | "waiting" | "success" | "failure"
export type CardStatus =
  | "planned" | "queued" | "running" | "complete" | "reused" | "verified" | "warning" | "failed" | "skipped"
  | "waiting" | "approved" | "rejected"

export const symbols: Record<CardStatus, string> = {
  planned: "○", queued: "⏳", running: "▶️", complete: "✅",
  reused: "♻️", verified: "✅", warning: "⚠️", failed: "❌", skipped: "➖",
  waiting: "⏳", approved: "✅", rejected: "❌",
}
export const plainSymbols: Record<CardStatus, string> = { planned: "∗", queued: "∗", running: "►", complete: "✓", reused: "✓", verified: "✓",
  warning: "!", failed: "✗", skipped: "–", waiting: "∗", approved: "✓", rejected: "✗" }
export const finished: ReadonlySet<string> = new Set(["complete", "reused", "verified", "warning", "failed", "skipped", "approved", "rejected"])

export const escape = (text: string) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")

/** Only https links without credentials; anything else stays plain text. */
export const safeUrl = (value: string | undefined): string | undefined => {
  if (!value) return undefined
  try {
    const url = new URL(value)
    return url.protocol === "https:" && !url.username && !url.password ? url.href.replaceAll("|", "%7C") : undefined
  } catch { return undefined }
}
export const link = (url: string | undefined, label: string): string => url ? `<${escape(url)}|${escape(label)}>` : escape(label)

/** Where a run came from and where to watch it. */
export interface CardSource {
  readonly repository?: string
  readonly revision?: string
  readonly detailsUrl?: string
}

/** `owner/repo@abc1234 • Dashboard`. Only canonical GitHub identities link; anything else stays plain, escaped text. */
export const sourceLinks = (source: CardSource): string => {
  const repository = (source.repository ?? "").replace(/^https:\/\/github\.com\//, "").replace(/\.git$/, "")
  const valid = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository)
  const url = valid ? `https://github.com/${repository}` : undefined
  const revision = source.revision ?? ""
  const commit = /^[a-f0-9]{7,64}$/i.test(revision)
  const shown = link(url && commit ? `${url}/commit/${revision}` : undefined, (commit ? revision.slice(0, 7) : revision).slice(0, 100))
  const where = repository && revision ? `${link(url, repository.slice(0, 200))}@${shown}` : repository ? link(url, repository.slice(0, 200)) : shown
  const dashboard = safeUrl(source.detailsUrl) ? link(safeUrl(source.detailsUrl), "Dashboard") : ""
  return [where, dashboard].filter(Boolean).join(" • ")
}

/** `▰▰▱ 2/3`, one cell a step. Past 15 the bar gets no longer, and it is full only when all is done. */
export const progress = (done: number, total: number): string => {
  const cells = Math.min(total, 15), full = Math.floor(done / total * cells)
  return `${"▰".repeat(full)}${"▱".repeat(cells - full)} ${done}/${total}`
}

/** `► deploy-flow · deploy · ▰▰▱ 2/3`: the phase, the step that matters now, and progress. */
export const statusTitle = (options: {
  readonly workflowId: string
  readonly phase: CardPhase
  readonly current?: string
  readonly done: number
  /** How many there are in all. Without it the title counts finished steps. */
  readonly total?: number
  readonly restored?: boolean
}): string => {
  const { workflowId, phase, current, done, total, restored } = options
  const count = total ? progress(done, total) :
    done ? `${done} step${done === 1 ? "" : "s"} done` : undefined
  const symbol = { running: "►", waiting: "∗", success: "✓", failure: "✗" }[phase]
  return `${symbol} ${workflowId.slice(0, 70)}${current ? ` · ${current.slice(0, 100)}` : " · Preparing"}${phase === "waiting" ? " · Awaiting review" : ""}${restored ? " · Restored" : ""}${count ? ` · ${count}` : ""}`.replace(/[\r\n]/g, " ")
}

/** The summary message: the title, then the source line. */
export const summaryBlocks = (title: string, context: string): Array<SlackBlock> => [
  { type: "section", text: { type: "mrkdwn", text: `*${escape(title)}*`, verbatim: true } },
  ...(context ? [{ type: "context", elements: [{ type: "mrkdwn", text: context, verbatim: true }] }] : []),
]

/** One compact checklist, split into sections to respect Slack's text limit. A line's
 * `\n   > reason` stays a quote. At most 100 lines. */
export const checklistBlocks = (lines: ReadonlyArray<string>, empty = "Preparing checks…"): Array<SlackBlock> => {
  const blocks: Array<SlackBlock> = []
  let section = ""
  for (const line of lines.slice(0, 100)) {
    const safe = escape(line).replaceAll("\n   &gt; ", "\n   > ").slice(0, 1100)
    if (section.length + safe.length > 2800) {
      blocks.push({ type: "section", text: { type: "mrkdwn", text: section, verbatim: true } })
      section = ""
    }
    section += `${safe}\n`
  }
  blocks.push({ type: "section", text: { type: "mrkdwn", text: section || empty, verbatim: true } })
  return blocks
}

/** A step-list line: `2. ✅ build`, `3. ⏳ *Ship it?* — waiting` (the current one is bold), `4. ○ deploy` (still to come). */
export const checklistLine = (index: number, status: CardStatus, label: string, current = false): string =>
  `${index + 1}. ${stepLine(status, label, current)}`
/** The same without its number, for a list that leaves steps out. */
export const stepLine = (status: CardStatus, label: string, current = false): string =>
  `${symbols[status]} ${current && !label.includes("*") ? `*${label}*` : label}${status === "complete" || status === "planned" ? "" : ` — ${status}`}`

/** The question a run waits on, and its buttons. */
export const approvalBlocks = (request: { readonly title: string; readonly summary?: string }, buttons: ReadonlyArray<SlackBlock>, blockId?: string): Array<SlackBlock> => [
  { type: "section", text: { type: "plain_text", text: [request.title, request.summary].filter(Boolean).join("\n").slice(0, 3000) } },
  ...(buttons.length ? [{ type: "actions", ...(blockId ? { block_id: blockId.slice(0, 255) } : {}), elements: buttons }] : []),
]
