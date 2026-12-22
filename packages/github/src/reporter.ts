import { type PlanNode, type RuntimeEvent, type WorkflowPlan } from "@effect-ci/ci"
import { formatCondition } from "@effect-ci/ci/internal"
import {
  createCheck,
  updateCheck,
  type CheckRun,
  type CreateCheckOptions,
  type CheckConclusion,
  type UpdateCheckOptions,
} from "./index.ts"

export interface ReporterOptions {
  /** Host-only values to mask before displaying retained command diagnostics. */
  readonly redactValues?: ReadonlyArray<string>
  /** CI may complete before a separate deployment continuation/native run. */
  readonly completionScope?: "ci"
  readonly executionEnvironment?: "GitHub Actions" | "Cloudflare" | "Local"
  readonly detailsUrl?: string
  readonly externalId?: string
  readonly appSlug?: string
  readonly repository: string
  readonly sha: string
  readonly summaryCheckId?: number
  readonly token: string
  /** One of several jobs that each run some of the workflow's steps. Its own steps keep the names the whole
   * workflow gives them; a step it only shares (a checkout, an install) carries the group, so another job's
   * result never stands in for it. */
  readonly group?: { readonly name: string; readonly workflowId: string; readonly plan: WorkflowPlan; readonly own: ReadonlySet<string> }
}

export interface ReporterClient {
  readonly createCheck: (options: CreateCheckOptions) => Promise<CheckRun>
  readonly updateCheck: (options: UpdateCheckOptions) => Promise<CheckRun>
}

interface StepCheck {
  readonly id: number
  readonly htmlUrl: string
  optional: boolean
  status: PlanNode["status"]
  name: string
}

const MAX_OUTPUT_LENGTH = 60_000

const branchSuffix = (index: number): string => {
  let value = index + 1
  let suffix = ""

  while (value > 0) {
    value -= 1
    suffix = String.fromCharCode(97 + (value % 26)) + suffix
    value = Math.floor(value / 26)
  }

  return suffix
}

const planStages = (value: WorkflowPlan) => {
  const stages = new Map<string, number>()

  for (const node of value.nodes) {
    stages.set(
      node.id,
      1 +
        Math.max(
          0,
          ...[
            ...node.dependencies,
            ...node.after,
            ...(node.rollbackFor ? [node.rollbackFor] : []),
          ].map((dependency) => stages.get(dependency) ?? 0),
        ),
    )
  }

  const groups = new Map<number, Array<PlanNode>>()

  for (const node of value.nodes) {
    const stage = stages.get(node.id) ?? 1
    groups.set(stage, [...(groups.get(stage) ?? []), node])
  }

  return groups
}

const mermaidLabel = (value: string): string =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll("\n", " ")
    .replaceAll("\r", " ")

const statusLabel = (status: PlanNode["status"]): string =>
  ({
    planned: "○",
    queued: "◷",
    running: "▶",
    complete: "✅",
    reused: "♻ reused",
    verified: "✅ verified",
    warning: "⚠",
    failed: "❌",
    skipped: "⊘",
  })[status]

const checkLink = (value: string | undefined, repository: string): string | undefined => {
  if (!value) return undefined
  try {
    const url = new URL(value)
    const path = url.pathname.slice(`/${repository}/`.length)
    return url.protocol === "https:" &&
      url.hostname === "github.com" &&
      !url.username &&
      !url.password &&
      !url.port &&
      url.pathname.startsWith(`/${repository}/`) &&
      /^(?:runs\/\d+|actions\/runs\/\d+(?:\/job\/\d+)?)$/.test(path)
      ? url.href
      : undefined
  } catch {
    return undefined
  }
}

const planDiagram = (
  value: WorkflowPlan,
  currentStep?: string,
  checks: ReadonlyMap<string, StepCheck> = new Map(),
  repository = "",
): string => {
  const identifiers = new Map(value.nodes.map((node, index) => [node.id, `step${index}`] as const))
  const lines = ["flowchart LR"]

  for (const node of value.nodes) {
    const check = checks.get(node.id)
    const status = check?.status ?? node.status
    lines.push(
      `  ${identifiers.get(node.id)}["${statusLabel(status)} ${mermaidLabel(node.id)}${node.optional ? " (optional)" : ""}"]`,
    )
    const url = checkLink(check?.htmlUrl, repository)
    if (url)
      lines.push(
        `  click ${identifiers.get(node.id)} href ${JSON.stringify(url)} "Open check" _top`,
      )
  }

  for (const node of value.nodes) {
    for (const dependency of node.dependencies) {
      const from = identifiers.get(dependency)
      const to = identifiers.get(node.id)
      if (from && to) lines.push(`  ${from} --> ${to}`)
    }

    for (const dependency of node.after) {
      const from = identifiers.get(dependency)
      const to = identifiers.get(node.id)
      if (from && to) lines.push(`  ${from} -. after .-> ${to}`)
    }

    if (node.rollbackFor) {
      const from = identifiers.get(node.rollbackFor)
      const to = identifiers.get(node.id)
      if (from && to) lines.push(`  ${from} -. rollback .-> ${to}`)
    }
  }

  const current = currentStep && identifiers.get(currentStep)
  if (current) {
    lines.push("  classDef current fill:#0969da,color:#fff,stroke:#0550ae,stroke-width:3px")
    lines.push(`  class ${current} current`)
  }

  return lines.join("\n")
}

const markdownLabel = (value: string): string =>
  value.replaceAll(/([\\`*_[\]<>])/g, "\\$1").replaceAll(/[\r\n]/g, " ")

const stepLinks = (
  plan: WorkflowPlan,
  checks: ReadonlyMap<string, StepCheck>,
  repository: string,
): string =>
  plan.nodes
    .map((node) => {
      const check = checks.get(node.id)
      const label = `${statusLabel(check?.status ?? node.status)} ${markdownLabel(node.id)}`
      const url = checkLink(check?.htmlUrl, repository)
      return url ? `[${label}](<${url}>)` : label
    })
    .join(" · ")

const planSummary = (value: WorkflowPlan): string => {
  const groups = planStages(value)
  const lines = [
    "### Execution graph",
    "",
    "```mermaid",
    planDiagram(value),
    "```",
    "",
    "<details>",
    "<summary>Text view</summary>",
    "",
  ]

  for (const [stage, nodes] of groups) {
    const ordered = [...nodes].sort((left, right) => left.id.localeCompare(right.id))

    if (ordered.length === 1) {
      const node = ordered[0]!
      const dependencies =
        node.dependencies.length > 0
          ? ` — depends on ${node.dependencies.map((id) => `\`${id}\``).join(", ")}`
          : ""
      const after =
        node.after.length > 0 ? ` — after ${node.after.map((id) => `\`${id}\``).join(", ")}` : ""
      const optional = node.optional ? " — **optional**" : ""
      const condition = node.condition ? ` — if \`${formatCondition(node.condition)}\`` : ""
      const rollback = node.rollbackFor ? ` — rolls back \`${node.rollbackFor}\`` : ""
      lines.push(
        `${stage}. \`${node.id}\`${dependencies}${after}${condition}${rollback}${optional}`,
      )
      continue
    }

    lines.push(`${stage}. **In parallel**`)

    for (const [index, node] of ordered.entries()) {
      const dependencies =
        node.dependencies.length > 0
          ? ` — depends on ${node.dependencies.map((id) => `\`${id}\``).join(", ")}`
          : ""
      const after =
        node.after.length > 0 ? ` — after ${node.after.map((id) => `\`${id}\``).join(", ")}` : ""
      const optional = node.optional ? " — **optional**" : ""
      const condition = node.condition ? ` — if \`${formatCondition(node.condition)}\`` : ""
      const rollback = node.rollbackFor ? ` — rolls back \`${node.rollbackFor}\`` : ""
      lines.push(
        `   - ${stage}${branchSuffix(index)}. \`${node.id}\`${dependencies}${after}${condition}${rollback}${optional}`,
      )
    }
  }

  lines.push("", "</details>")

  return lines.join("\n")
}

const planText = (value: WorkflowPlan): string =>
  value.nodes
    .filter(
      (node) =>
        node.commands.length > 0 ||
        node.approvals?.length ||
        node.artifacts.length > 0 ||
        node.secrets.length > 0 ||
        node.condition ||
        node.rollbackFor,
    )
    .map((node) => {
      const commands = node.commands
        .map((entry) => `$ ${entry.command}\n# cwd: ${entry.cwd}`)
        .join("\n\n")
      const approval = (node.approvals ?? [])
        .map((entry) => `**Approval:** ${entry.title}\n\n${entry.summary}`)
        .join("\n\n")
      const metadata = [
        node.condition ? `**Condition:** \`${formatCondition(node.condition)}\`` : "",
        node.rollbackFor ? `**Rolls back:** \`${node.rollbackFor}\`` : "",
        node.secrets.length > 0
          ? `**Secrets required:** ${node.secrets.map((name) => `\`${name}\``).join(", ")}`
          : "",
        ...node.artifacts.map(
          (artifact) =>
            `**Artifact ${artifact.direction}:** \`${artifact.name}\` (${artifact.paths.map((path) => `\`${path}\``).join(", ")})`,
        ),
      ]
        .filter(Boolean)
        .join("\n\n")
      const details = [approval, metadata, commands ? `\`\`\`sh\n${commands}\n\`\`\`` : ""]
        .filter(Boolean)
        .join("\n\n")

      return `#### ${node.id}${node.optional ? " (optional)" : ""}\n\n${details}`
    })
    .join("\n\n")

const checkOutput = (
  workflowId: string,
  stepId: string,
  status: PlanNode["status"],
  optional: boolean,
): {
  readonly conclusion?: CheckConclusion
  readonly status?: "queued" | "in_progress"
  readonly summary: string
  readonly title: string
} => {
  switch (status) {
    case "planned":
    case "queued":
      return {
        title: `${stepId} is queued`,
        summary: `Waiting to run as ${optional ? "an optional" : "a required"} part of ${workflowId}.`,
        status: "queued",
      }
    case "running":
      return {
        title: `${stepId} is running`,
        summary: `Running as part of ${workflowId}.`,
        status: "in_progress",
      }
    case "complete":
      return {
        title: `${stepId} passed`,
        summary: `Completed successfully as part of ${workflowId}.`,
        conclusion: "success",
      }
    case "reused":
      return {
        title: `${stepId} was reused`,
        summary: `Reused from an unaffected earlier attempt of ${workflowId}.`,
        conclusion: "success",
      }
    case "verified":
      return {
        title: `${stepId} was already verified`,
        summary: `Trusted signed evidence matched this exact revision and action in ${workflowId}.`,
        conclusion: "success",
      }
    case "warning":
      return {
        title: `${stepId} completed with a warning`,
        summary: `This optional check failed without blocking ${workflowId}.`,
        conclusion: "neutral",
      }
    case "failed":
      return {
        title: `${stepId} failed`,
        summary: `Failed while running as part of ${workflowId}.`,
        conclusion: "failure",
      }
    case "skipped":
      return {
        title: `${stepId} was skipped`,
        summary: `This action did not run as part of ${workflowId}.`,
        conclusion: "skipped",
      }
  }
}

export class Reporter {
  private readonly checks = new Map<string, StepCheck>()
  private readonly output = new Map<string, string>()
  private readonly failures = new Map<string, string>()
  private completed = false
  private mode: WorkflowPlan["mode"] = "execute"
  private plan: WorkflowPlan | undefined
  private workflowId = "effect-ci"
  private executionEnvironment = "Local"

  private readonly client: ReporterClient
  private readonly options: ReporterOptions
  private readonly redactValues: ReadonlyArray<string>

  constructor(options: ReporterOptions, client: ReporterClient = { createCheck, updateCheck }) {
    const { redactValues, ...requestOptions } = options
    this.options = requestOptions
    this.redactValues = [options.token, ...(redactValues ?? [])].filter(Boolean).sort((a, b) => b.length - a.length)
    this.client = client
  }

  get isComplete(): boolean {
    return this.completed
  }

  get size(): number {
    return this.checks.size
  }

  private appendOutput(stepId: string, stream: "stdout" | "stderr", text: string) {
    for (const value of this.redactValues)
      text = text.replaceAll(value, "[redacted]")
    const prefix = stream === "stderr" ? "[stderr] " : ""
    const next = `${this.output.get(stepId) ?? ""}${prefix}${text}`

    this.output.set(
      stepId,
      next.length > MAX_OUTPUT_LENGTH
        ? `[output truncated]\n${next.slice(-MAX_OUTPUT_LENGTH)}`
        : next,
    )
  }

  private outputText(stepId: string): string | undefined {
    const text = this.output.get(stepId)?.trimEnd()
    if (!text) return undefined
    // A tool can emit Markdown fences. Keep its output inside the log block.
    const fence = "`".repeat(
      Math.max(3, ...Array.from(text.matchAll(/`+/g), (match) => match[0].length + 1)),
    )
    return `#### Command output\n\n${fence}console\n${text}\n${fence}`
  }

  private async publishStep(
    stepId: string,
    status: PlanNode["status"],
    name?: string,
    optional = false,
  ) {
    const existing = this.checks.get(stepId)
    name ??= existing?.name ?? this.sharedName(stepId) ?? `${this.executionEnvironment} / ${this.workflowId} / ${stepId}`
    const states = new Map(this.checks)
    states.set(stepId, {
      id: existing?.id ?? 0,
      htmlUrl: existing?.htmlUrl ?? "",
      name,
      status,
      optional,
    })
    const output = checkOutput(this.workflowId, stepId, status, optional)
    const text =
      [
        this.failures.get(stepId) ?? (status === "failed" && !this.output.has(stepId)
          ? "#### Failure details\n\nNo stdout or stderr was captured. Inspect the failed action checkpoint; no process exit is established by this missing output."
          : undefined),
        this.outputText(stepId),
        this.plan
          ? `### Execution graph\n\n\`\`\`mermaid\n${planDiagram(this.plan, stepId, states, this.options.repository)}\n\`\`\`\n\n${stepLinks(this.plan, states, this.options.repository)}`
          : undefined,
      ]
        .filter(Boolean)
        .join("\n\n") || undefined

    if (!existing) {
      const check = await this.client.createCheck({
        ...this.options,
        name,
        title: output.title,
        summary: output.summary,
        ...(text ? { text } : {}),
        ...(output.status ? { status: output.status } : {}),
        ...(output.conclusion ? { conclusion: output.conclusion } : {}),
        ...(this.options.externalId ? { externalId: `${this.options.externalId}:${stepId}` } : {}),
      })

      this.checks.set(stepId, {
        id: check.id,
        htmlUrl: check.htmlUrl,
        status,
        optional,
        name,
      })
      return
    }

    await this.client.updateCheck({
      token: this.options.token,
      repository: this.options.repository,
      checkId: existing.id,
      ...(this.options.detailsUrl ? { detailsUrl: this.options.detailsUrl } : {}),
      name,
      title: output.title,
      summary: output.summary,
      ...(text ? { text } : {}),
      ...(output.status ? { status: output.status } : {}),
      ...(output.conclusion ? { conclusion: output.conclusion } : {}),
    })
    existing.status = status
    existing.optional = optional
    existing.name = name
  }

  /** A step one group's job only shares (a checkout, an install) carries the group's name. */
  private sharedName(stepId: string): string | undefined {
    const { group } = this.options
    return group && !group.own.has(stepId) ? `${this.executionEnvironment} / ${this.workflowId} (${group.name}) / ${stepId}` : undefined
  }

  private stepCheckNames(value: WorkflowPlan): ReadonlyMap<string, string> {
    const { group } = this.options
    // A group's own steps take the plain names a GitHub run shows (its step events come before the plan),
    // so they never change when the plan arrives.
    if (group) {
      return new Map(value.nodes.map(({ id }) => [id, this.sharedName(id) ?? `${this.executionEnvironment} / ${this.workflowId} / ${id}`]))
    }
    const groups = planStages(value)
    const width = String(Math.max(0, ...groups.keys())).length
    const names = new Map<string, string>()

    for (const [stage, nodes] of groups) {
      const prefix = String(stage).padStart(width, "0")
      const stepIds = nodes.map((node) => node.id)

      for (const [index, stepId] of [...stepIds].sort().entries()) {
        const ordinal = stepIds.length > 1 ? `${prefix}${branchSuffix(index)}` : prefix
        const node = nodes.find((candidate) => candidate.id === stepId)
        names.set(
          stepId,
          `${this.executionEnvironment} / ${this.workflowId} / ${ordinal}. ${stepId}${node?.optional ? " (optional)" : ""}`,
        )
      }
    }

    return names
  }

  private async updateSummary(
    status: "in_progress" | "completed",
    conclusion?: "success" | "failure",
  ) {
    if (!this.options.summaryCheckId) return

    await this.client.updateCheck({
      token: this.options.token,
      repository: this.options.repository,
      checkId: this.options.summaryCheckId,
      name: `${this.executionEnvironment} / ${this.workflowId}`,
      title: conclusion
        ? `${this.workflowId}${this.options.completionScope === "ci" ? " CI checks" : ""} ${conclusion === "success" ? "passed" : "failed"} on Cloudflare`
        : `${this.workflowId} is running on Cloudflare`,
      summary: conclusion
        ? this.options.completionScope === "ci"
          ? conclusion === "success"
            ? "CI checks and required execution evidence passed. Deployment finalization is tracked separately; this is not a deployment or native release success."
            : "CI checks or required execution evidence failed. No successful deployment is implied."
          : `The native Cloudflare Workflow completed with ${conclusion}.`
        : "A native Cloudflare Workflow is executing this commit.",
      status,
      ...(conclusion ? { conclusion } : {}),
    })
  }

  async report(event: RuntimeEvent): Promise<void> {
    switch (event.type) {
      case "approval.requested":
      case "approval.resolved":
      case "dependency.added":
        return
      case "workflow.started":
        this.workflowId = this.options.group?.workflowId ?? event.workflowId
        this.executionEnvironment =
          this.options.executionEnvironment ??
          (event.environment === "cloudflare" ? "Cloudflare" : "Local")
        this.mode = event.mode
        await this.updateSummary("in_progress")
        return
      case "step.status":
        if (this.mode === "execute") {
          await this.publishStep(event.stepId, event.status, undefined, event.optional)
        }
        return
      case "step.output":
        this.appendOutput(event.stepId, event.stream, event.text)
        return
      case "step.command.failed":
        this.failures.set(event.stepId, `#### Failure details\n\nCommand exited with exit ${event.diagnostics.exitCode}.${event.diagnostics.output.truncated ? " Captured output was truncated." : ""}`)
        // This event owns the retained failure streams; ordinary step.output
        // events are not guaranteed when an executor fails before returning.
        this.output.delete(event.stepId)
        this.appendOutput(event.stepId, "stdout", event.diagnostics.output.stdout)
        this.appendOutput(event.stepId, "stderr", event.diagnostics.output.stderr)
        return
      case "step.command.unavailable":
        this.failures.set(event.stepId, `#### Failure details\n\nCommand result unavailable (${event.stage}). Process exit unknown. No stdout or stderr was captured. External effects may already exist. Do not rerun automatically; reconcile this run's action checkpoint.`)
        return
      case "workflow.plan": {
        this.workflowId = this.options.group?.workflowId ?? event.workflowId
        this.plan = event.plan
        this.executionEnvironment =
          this.options.executionEnvironment ??
          (event.plan.environment === "cloudflare" ? "Cloudflare" : "Local")

        if (this.mode === "execute") {
          const names = this.stepCheckNames(event.plan)

          for (const node of event.plan.nodes) {
            await this.publishStep(node.id, node.status, names.get(node.id), node.optional)
          }
        }
        return
      }
      case "workflow.completed":
        if (this.mode === "plan" && this.plan) {
          const text = planText(this.plan)
          const check = await this.client.createCheck({
            ...this.options,
            name: `${this.executionEnvironment} / ${this.workflowId} / 0. plan`,
            title:
              event.conclusion === "success"
                ? `${this.workflowId} plan ready`
                : `${this.workflowId} plan failed`,
            summary: planSummary(this.plan),
            ...(text ? { text } : {}),
            conclusion: event.conclusion,
            ...(this.options.externalId ? { externalId: `${this.options.externalId}:plan` } : {}),
          })

          this.checks.set("plan", {
            id: check.id,
            htmlUrl: check.htmlUrl,
            status: event.conclusion === "success" ? "complete" : "failed",
            optional: false,
            name: `${this.executionEnvironment} / ${this.workflowId} / 0. plan`,
          })
        }

        // Earlier checks must include the final state and links of later siblings too.
        if (this.mode === "execute" && this.plan) {
          for (const [stepId, check] of this.checks) {
            await this.publishStep(stepId, check.status, check.name, check.optional)
          }
        }

        await this.updateSummary("completed", event.conclusion)
        this.completed = true
        return
    }
  }

  async abort(): Promise<void> {
    if (this.completed) return

    if (this.checks.size === 0) {
      await this.publishStep("startup", "failed")
    } else {
      for (const [stepId, check] of this.checks) {
        if (check.status === "queued" || check.status === "running") {
          await this.publishStep(
            stepId,
            check.status === "running" ? "failed" : "skipped",
            undefined,
            check.optional,
          )
        }
      }
    }

    await this.updateSummary("completed", "failure")
  }
}
