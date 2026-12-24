import type { ApprovalRequest, RuntimeEvent } from "@effect-ci/ci"
// The card module alone: @effect-ci/ci/internal pulls in node: modules a Worker bundle can't resolve.
import * as SlackCard from "@effect-ci/ci/slack-card"
import { copyHealthMetrics, type HealthMetrics } from "./health-metrics.ts"
import { failedCommandOutput } from "./failed-command-output.ts"

export type SlackBlock = SlackCard.SlackBlock
export interface RunHealth {
  readonly phase: 10 | 25 | 75 | 100
  readonly decision: "uncertain" | "advance" | "rollback" | "regression"
  readonly evidenceSource: "closed-client-http-cohort" | "native-wobs" | "experimental-native-wobs"
  readonly metrics?: Readonly<HealthMetrics>
}
export interface RunIdentity {
  readonly instanceId: string
  readonly repository: string
  readonly revision: string
  readonly detailsUrl?: string
  readonly slackApprovalsEnabled?: boolean
}

/** Provider-neutral status only: no output, event payloads, or approval capabilities. */
export interface RunSnapshot {
  readonly identity: Readonly<Pick<RunIdentity, "instanceId" | "repository" | "revision" | "detailsUrl">>
  readonly workflowId: string
  readonly phase: "running" | "waiting" | "success" | "failure"
  readonly health?: Readonly<RunHealth>
  readonly checks: ReadonlyArray<{
    readonly id: string
    readonly status: keyof typeof symbols
    readonly optional: boolean
    readonly dependencies: ReadonlyArray<string>
    readonly failureReason?: string
  }>
}

const { symbols, plainSymbols, finished, escape, safeUrl, link, sourceLinks } = SlackCard

/** Reconstructed on replay. Enrolled redacted failure presentation stays outside semantic snapshots. */
export class RunCard {
  private workflowId = "Effect CI"
  private phase: "running" | "waiting" | "success" | "failure" = "running"
  private readonly checks = new Map<string, { status: keyof typeof symbols; optional: boolean; dependencies: Set<string> }>()
  private readonly timings = new Map<string, { start: number; end?: number }>()
  private latestTimestamp = 0
  /** The questions that wait, by request: two steps can ask at once. */
  private readonly reviews = new Map<string, { readonly stepId: string; readonly request: ApprovalRequest; readonly url?: string; readonly at: number }>()
  /** How each step's questions were answered. */
  private readonly answers = new Map<string, Array<{ readonly title: string; readonly decision: "approved" | "rejected"; readonly by: string }>>()
  private health: Readonly<RunHealth & { fileId?: string }> | undefined
  private lastHealthChart: Readonly<{ phase: RunHealth["phase"]; fileId: string }> | undefined
  private readonly identity: RunIdentity
  private readonly failures = new Map<string, string>()
  private resultLink: { label: string; url: string } | undefined
  private readonly commandFailures = new Map<string, ReturnType<typeof failedCommandOutput>>()
  private readonly attachedLogs = new Set<string>()

  commandLog(stepId: string): string | undefined {
    const output = this.commandFailures.get(stepId)
    return output && output.text.length > 1200 ? output.snippetText : undefined
  }

  attachCommandLog(stepId: string, fileId: string): void {
    if (/^F[A-Z0-9]+$/.test(fileId) && this.commandFailures.has(stepId)) this.attachedLogs.add(stepId)
  }
  private lastCompletedStep: string | undefined
  private readonly progressSteps: ReadonlyArray<string> | undefined
  private readonly options: { failedCommandOutput?: { redactValues: ReadonlyArray<string> } }

  constructor(identity: RunIdentity, options: { failedCommandOutput?: { redactValues: ReadonlyArray<string> }; progressSteps?: ReadonlyArray<string> } = {}) {
    this.identity = identity
    this.options = options
    if (options.progressSteps && (options.progressSteps.length > 100 || new Set(options.progressSteps).size !== options.progressSteps.length ||
        options.progressSteps.some(id => !id.trim() || id.length > 200 || /[\r\n]/.test(id)))) throw Error("Invalid progress steps")
    this.progressSteps = options.progressSteps ? Object.freeze([...options.progressSteps]) : undefined
  }

  private check(id: string) {
    let check = this.checks.get(id)
    if (!check) {
      check = { status: "queued" as const, optional: false, dependencies: new Set<string>() }
      this.checks.set(id, check)
    }

    return check
  }

  update(event: RuntimeEvent): boolean {
    this.workflowId = event.workflowId
    const timestamp = Date.parse(event.timestamp)
    if (Number.isFinite(timestamp)) this.latestTimestamp = Math.max(this.latestTimestamp, timestamp)
    switch (event.type) {
      case "workflow.started": return true
      case "step.status":
        Object.assign(this.check(event.stepId), { status: event.status, optional: event.optional })
        if (Number.isFinite(timestamp)) {
          if (event.status === "running" && (!this.timings.has(event.stepId) || this.timings.get(event.stepId)!.end !== undefined))
            this.timings.set(event.stepId, { start: timestamp })
          else if (finished.has(event.status)) {
            const timing = this.timings.get(event.stepId)
            if (timing) timing.end = timestamp
          }
        }
        if (["complete", "reused", "verified", "warning"].includes(event.status)) this.lastCompletedStep = event.stepId
        if (event.status !== "failed") this.failures.delete(event.stepId)
        if (["queued", "running"].includes(event.status)) {
          this.commandFailures.delete(event.stepId)
          this.attachedLogs.delete(event.stepId)
        }

        return true
      case "step.command.failed": {
        if (!this.options.failedCommandOutput || event.diagnostics.stepId !== event.stepId ||
            (!this.commandFailures.has(event.stepId) && this.commandFailures.size >= 100)) return false
        const output = failedCommandOutput(event.diagnostics, this.options.failedCommandOutput.redactValues)
        if (!output) return false
        this.check(event.stepId).status = "failed"
        this.commandFailures.set(event.stepId, output)
        return true
      }
      case "step.command.unavailable":
        if (event.stage !== "container-execution" && event.stage !== "checkpoint-ack") return false
        this.setFailure(event.stepId, `Command result unavailable (${event.stage}). Process exit unknown. No stdout or stderr was captured. External effects may already exist; reconcile this run and do not rerun automatically.`)
        return true
      case "dependency.added":
        this.check(event.stepId).dependencies.add(event.dependency)

        return false
      case "workflow.plan":
        for (const node of event.plan.nodes) {
          Object.assign(this.check(node.id), { status: node.status, optional: node.optional, dependencies: new Set(node.dependencies) })
        }

        return true
      case "approval.requested":
        this.phase = "waiting"
        this.check(event.stepId).status = "waiting"
        this.reviews.set(event.requestId, { stepId: event.stepId, request: event.approval, at: timestamp })
        if (Number.isFinite(timestamp) && !this.timings.has(event.stepId)) this.timings.set(event.stepId, { start: timestamp })

        return true
      case "approval.resolved":
        const asked = this.reviews.get(event.requestId), title = event.title ?? asked?.request.title
        if (title) this.answers.set(event.stepId, [...this.answers.get(event.stepId) ?? [], { title, decision: event.decision,
          // Slack's own ids name nobody.
          by: event.actor?.startsWith("slack:") ? " in Slack" : event.actor ? ` by ${event.actor.slice(0, 100)}` : "" }])
        this.reviews.delete(event.requestId)
        this.phase = event.decision !== "approved" ? "failure" : this.reviews.size ? "waiting" : "running"
        this.check(event.stepId).status = event.decision
        if (Number.isFinite(timestamp)) {
          const timing = this.timings.get(event.stepId)
          if (timing) {
            timing.end = timestamp
            // The time a step waited for its answer isn't its work.
            if (asked && Number.isFinite(asked.at)) timing.start += timestamp - asked.at
          }
        }

        return true
      case "workflow.completed":
        this.phase = event.conclusion
        this.reviews.clear()

        return true
      default: return false
    }
  }

  /** The signed address of one question; it names the question it is for. */
  setReviewUrl(url: string): void {
    const requestId = decodeURIComponent(new URL(url).pathname.split("/").at(-1)!), review = this.reviews.get(requestId)
    if (review) this.reviews.set(requestId, { ...review, url })
  }

  /** Approve and Reject for one question, once its signed address is known and this host takes clicks from Slack. */
  private buttons(requestId: string, url: string | undefined): ReadonlyArray<SlackBlock> {
    const token = url && this.identity.slackApprovalsEnabled ? new URL(url).searchParams.get("token") : undefined
    if (!token) return []
    const value = JSON.stringify({ instanceId: this.identity.instanceId, requestId, token })
    return [
      { type: "button", text: { type: "plain_text", text: "Approve" }, style: "primary", action_id: "approve_release", value },
      { type: "button", text: { type: "plain_text", text: "Reject" }, style: "danger", action_id: "reject_release", value },
    ]
  }

  /** Host-owned public evidence link; never pass a signed capability or secret. */
  setResultLink(label: string, url: string): void {
    const safe = safeUrl(url)
    if (!safe || url.length > 2048 || !label.trim() || label.length > 80 || /[\r\n]/.test(label))
      throw new Error("Invalid result link")
    this.resultLink = { label, url: safe }
  }

  /** Host-sanitized diagnostic only. Never pass raw errors, logs or capability payloads. */
  setFailure(stepId: string, reason: string): void {
    if (typeof reason !== "string" || !reason.trim() || reason.length > 500) throw new Error("Invalid failure presentation")
    this.check(stepId).status = "failed"
    this.failures.set(stepId, reason.replace(/[\r\n]/g, " "))
  }

  /** Presentation only: never authorizes promotion or converts uncertainty to health.
   * Reconstruct from checkpointed observations and private image receipts on replay.
   */
  setHealth(health: RunHealth, fileId?: string): void {
    if (![10, 25, 75, 100].includes(health.phase) ||
      !["uncertain", "advance", "rollback", "regression"].includes(health.decision) ||
      !["closed-client-http-cohort", "native-wobs", "experimental-native-wobs"].includes(health.evidenceSource) ||
      (fileId !== undefined && !/^F[A-Z0-9]+$/.test(fileId))) throw new Error("Invalid health presentation")
    this.health = Object.freeze({ phase: health.phase, decision: health.decision,
      evidenceSource: health.evidenceSource, ...(health.metrics ? { metrics: copyHealthMetrics(health.metrics) } : {}),
      ...(fileId ? { fileId } : {}) })
    if (fileId) this.lastHealthChart = Object.freeze({ phase: health.phase, fileId })
  }

  snapshot(): RunSnapshot {
    const { instanceId, repository, revision, detailsUrl } = this.identity
    return Object.freeze({
      identity: Object.freeze({ instanceId, repository, revision, ...(detailsUrl ? { detailsUrl } : {}) }),
      workflowId: this.workflowId,
      phase: this.phase,
      ...(this.health ? { health: Object.freeze({ phase: this.health.phase,
        decision: this.health.decision, evidenceSource: this.health.evidenceSource,
        ...(this.health.metrics ? { metrics: this.health.metrics } : {}) }) } : {}),
      checks: Object.freeze(Array.from(this.checks, ([id, check]) => Object.freeze({
        id, status: check.status, optional: check.optional,
        dependencies: Object.freeze(Array.from(check.dependencies)),
        ...(this.failures.has(id) ? { failureReason: this.failures.get(id)! } : {}),
      }))),
    })
  }

  /** A native table in the first thread reply, never a capability or raw payload. */
  renderDetails(stepLinks: ReadonlyMap<string, string> = new Map()): { text: string; blocks: ReadonlyArray<SlackBlock> } {
    const cell = (text: string, url?: string) => url ? { type: "rich_text", elements: [{ type: "rich_text_section",
      elements: [{ type: "link", url, text: text.slice(0, 80) }] }] } : { type: "raw_text", text: text.slice(0, 80) }
    const ids = [...new Set([...(this.progressSteps ?? []), ...this.checks.keys()])]
    if (!ids.length) return { text: "Preparing steps…", blocks: [
      { type: "section", text: { type: "plain_text", text: "Preparing steps…" } },
    ] }
    // One table per message, at most 100 rows including its header. Preserve
    // full textual status for screen readers; glyphs are visual shorthand only.
    const rows = ids.slice(0, 99).map(id => ({ id, status: this.checks.get(id)?.status ?? "planned" }))
    const time = (id: string, status: keyof typeof plainSymbols) => {
      if (status === "reused" || status === "verified") return "(cached)"
      const timing = this.timings.get(id)
      if (!timing) return "—"
      const seconds = Math.max(0, Math.round(((timing.end ?? this.latestTimestamp) - timing.start) / 1000))
      return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`
    }
    return { text: rows.map(({ id, status }) => `${id}: ${status}`).join("\n"), blocks: [
      { type: "table", column_settings: [{ is_wrapped: true }, { is_wrapped: false }, { is_wrapped: false }],
        rows: [[cell("Step"), cell("Status"), cell("Time")], ...rows.map(({ id, status }) => [
          cell(id, safeUrl(stepLinks.get(id))), cell(plainSymbols[status]), cell(time(id, status)),
        ])] },
      ...(ids.length > 99 ? [{ type: "context", elements: [{ type: "plain_text", text: `${ids.length - 99} more steps; see Dashboard.` }] }] : []),
    ] }
  }

  render(options: { hideSkipped?: boolean; rollbackStep?: string; minimal?: boolean; currentStep?: string; statusOnly?: boolean; onlyStep?: string } = {}): { text: string; blocks: ReadonlyArray<SlackBlock> } {
    const ordered: Array<string> = []
    const visited = new Set<string>()
    const visit = (id: string) => {
      if (visited.has(id)) return
      visited.add(id)
      for (const dependency of this.checks.get(id)?.dependencies ?? []) visit(dependency)
      if (this.checks.has(id)) ordered.push(id)
    }
    for (const id of this.checks.keys()) visit(id)

    const restored = Boolean(options.rollbackStep && (this.phase === "success" || this.phase === "failure") &&
      this.checks.get(options.rollbackStep)?.status === "complete")
    const headline = restored ? this.phase === "failure" ? "↩️ Rolled back" : "↩️ Previous version restored" :
      { running: "▶️ Running", waiting: "⏳ Awaiting approval", success: "✅ Passed", failure: "❌ Failed" }[this.phase]
    const questions = Array.from(this.reviews, ([requestId, { stepId, request, url }]) => ({ stepId, request, buttons: this.buttons(requestId, url) }))
    if (options.statusOnly) {
      const current = (this.phase === "success" ? this.lastCompletedStep : undefined) ?? ordered.find(id => this.checks.get(id)!.status === "waiting") ??
        ordered.find(id => ["failed", "rejected"].includes(this.checks.get(id)!.status)) ??
        ordered.find(id => this.checks.get(id)!.status === "running") ??
        ordered.find(id => ["queued", "planned"].includes(this.checks.get(id)!.status)) ?? ordered.at(-1)
      // Where a question is the news, its own words say it.
      const name = (id: string) => {
        const answer = this.answers.get(id)?.at(-1)
        return questions.find(({ stepId, buttons }) => stepId === id && buttons.length)?.request.title ??
          (answer && (answer.decision === "rejected" || SlackCard.isOwnQuestion(this.workflowId, id)) ? answer.title : id)
      }
      const done = ordered.filter(id => finished.has(this.checks.get(id)!.status)).length
      // A host-declared step total is a presentation contract, not a forecast.
      // If execution discovers another step, stop claiming that total.
      const total = this.progressSteps?.length && ordered.every(id => this.progressSteps!.includes(id)) ? this.progressSteps.length : undefined
      const title = SlackCard.statusTitle({ workflowId: this.workflowId, phase: this.phase, ...(current ? { current: name(current) } : {}), done,
        ...(total ? { total } : {}), restored })
      return { text: title, blocks: [
        ...SlackCard.summaryBlocks(title, sourceLinks(this.identity) + (this.resultLink ? ` • ${link(this.resultLink.url, this.resultLink.label.replace(/^Open /, "").replace(/^preview$/, "Preview").replace(/^checked build$/, "Checked build"))}` : "")),
        // Latest evidence remains visible without opening the thread, including
        // after terminal success/failure.
        ...(this.lastHealthChart ? [{ type: "image", slack_file: { id: this.lastHealthChart.fileId }, alt_text: `Latest successfully rendered health confidence intervals: Release ${this.lastHealthChart.phase}%; not a forecast` }] : []),
        ...(this.health && !this.health.fileId ? [{ type: "section", text: { type: "plain_text", text: `Release ${this.health.phase}% · ${this.health.decision} · chart unavailable${this.lastHealthChart ? `; last chart: ${this.lastHealthChart.phase}%` : ""}` } }] : []),
        // A question is here only while it waits, and only with its buttons: without them its step's reply has it.
        ...questions.filter(({ buttons }) => buttons.length).slice(0, 10).flatMap(({ request, buttons }) => SlackCard.approvalBlocks(request, buttons)),
      ] }
    }
    if (options.minimal) {
      const current = options.currentStep ?? ordered.find(id => this.checks.get(id)!.status === "waiting") ??
        ordered.find(id => this.checks.get(id)!.status === "running") ??
        ordered.find(id => this.checks.get(id)!.status === "failed") ??
        ordered.find(id => ["queued", "planned"].includes(this.checks.get(id)!.status)) ?? ordered.at(-1)
      // Each segment is 5% of candidate traffic, so every supported release
      // phase has an exact bar. The decision buttons already explain the pause.
      const title = restored ? `${headline}${this.phase === "failure" && current ? ` · ${current}` : ""}` :
        this.phase === "success" ? headline : this.health && (this.phase === "running" || this.phase === "waiting") ?
          `${this.workflowId} · ${"▰".repeat(this.health.phase / 5)}${"▱".repeat(20 - this.health.phase / 5)} ${this.health.phase}%` :
          `${headline}${current ? ` · ${current}` : ""}`
      // Reuse the existing capability/button builder, but never carry its checklist,
      // diagnostics, metric text or image into the continuously updated root card.
      const full = this.render({ ...options, minimal: false })
      const actions = full.blocks.filter(block => block.type === "actions")
      return { text: title, blocks: [
        { type: "header", text: { type: "plain_text", text: title.slice(0, 150) } },
        { type: "context", elements: [{ type: "mrkdwn", text: sourceLinks(this.identity), verbatim: true }] },
        ...actions,
      ] }
    }
    const lines = ordered.filter(id => (!options.onlyStep || id === options.onlyStep) && (!options.hideSkipped || this.checks.get(id)!.status !== "skipped")).map((id, index) => {
      const check = this.checks.get(id)!
      const timing = this.timings.get(id)
      const seconds = timing?.end === undefined ? undefined : Math.max(0, Math.round((timing.end - timing.start) / 1000))
      const duration = check.status === "reused" || check.status === "verified" ? "(cached)" :
        seconds === undefined ? undefined : seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`
      const suffix = options.onlyStep ? duration ? ` · ${duration}` : "" : check.status === "complete" ? "" : ` — ${check.status}`
      return `${options.onlyStep ? "" : `${index + 1}. `}${restored && id === options.rollbackStep ? "↩️" : (options.onlyStep ? plainSymbols : symbols)[check.status]} ${id}${suffix}${check.optional ? " (optional)" : ""}${this.failures.has(id) ? `\n   > ${this.failures.get(id)}` : ""}`
    })
    if (options.onlyStep) {
      const answers = (this.answers.get(options.onlyStep) ?? []).map(({ title, decision, by }) => `${plainSymbols[decision]} ${title} · ${decision}${by}`.replace(/[\r\n]/g, " "))
      // A question of the workflow itself is no step to anybody who reads this.
      lines.splice(0, answers.length && SlackCard.isOwnQuestion(this.workflowId, options.onlyStep) ? lines.length : 0, ...answers)
    }
    const blocks: Array<SlackBlock> = options.onlyStep ? [] : [
      { type: "header", text: { type: "plain_text", text: `${headline} · ${this.workflowId}`.slice(0, 150) } },
      { type: "context", elements: [{ type: "mrkdwn", text: sourceLinks(this.identity), verbatim: true }] },
      { type: "divider" },
    ]
    blocks.push(...SlackCard.checklistBlocks(lines))
    const output = options.onlyStep ? this.commandFailures.get(options.onlyStep) : undefined
    const commandFailure = output && options.onlyStep && this.attachedLogs.has(options.onlyStep) ? output.compact : output
    if (commandFailure) blocks.push(...commandFailure.blocks)
    if (lines.length > 100) blocks.push({ type: "context", elements: [{ type: "plain_text", text: `${lines.length - 100} more checks; see Workflow history.` }] })
    if (this.health) {
      const evidence = this.health.evidenceSource === "experimental-native-wobs" ? "Native Worker outcomes (experimental SQL)" :
        this.health.evidenceSource === "native-wobs" ? "Native WOBS" : "HTTP cohort (not WOBS)"
      if (!this.health.fileId) blocks.push({ type: "section", text: { type: "plain_text", text: `Release ${this.health.phase}% · ${this.health.decision} · ${evidence} · chart unavailable` } })
      if (this.health.fileId) blocks.push({ type: "image", slack_file: { id: this.health.fileId }, alt_text: "Observed health confidence intervals; not a forecast" })
    }
    const shown = options.onlyStep ? questions.filter(({ stepId, buttons }) => stepId === options.onlyStep && !buttons.length) : questions
    blocks.push(...shown.flatMap(({ request, buttons }) => SlackCard.approvalBlocks(request, buttons)))

    const review = shown.map(({ request }) => `\n${[request.title, request.summary].filter(Boolean).join("\n")}`).join("")
    const health = this.health ? `\nRelease ${this.health.phase}% · ${this.health.decision} · ${this.health.evidenceSource}` : ""

    return { text: options.onlyStep ? `${escape(lines.join("\n"))}${commandFailure ? `\n${escape(commandFailure.text)}` : ""}${health}${escape(review)}` : `${headline} · ${this.workflowId}\n${lines.join("\n")}${health}${review}\nRun: ${this.identity.instanceId}`, blocks }
  }
}
