import { hasWorkloadIdentity, workloadHeaders } from "./workload-auth.ts"
import { runOidc } from "./oidc.ts"
import { artifactsPushToken, artifactsRunId, artifactsTarget, candidateRef, fetchRevision, gitSendsArtifactsAuth, pushToArtifacts, hasGitRemote, remoteBranch, setupArtifactsRemote, type ArtifactsTarget } from "./push.ts"
import { vitePlusAvailable, vitePlusTasks } from "./vite-plus.ts"
import { traceBinary } from "@effect-ci/ci/trace"
import { environmentCheckCache, hostTrustedCheckCache, receiptCheckCache } from "./check-evidence.ts"
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { execFileSync } from "node:child_process"
import { basename, dirname, join, relative, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { parseArgs, parseEnv } from "node:util"
import { projectEnvironment } from "./project-env.ts"
import { determineAgent } from "@vercel/detect-agent"
import * as CI from "@effect-ci/ci"
import * as CIInternal from "@effect-ci/ci/internal"
import * as Effect from "effect/Effect"
import * as Logger from "effect/Logger"
import { CurrentLogAnnotations, MinimumLogLevel } from "effect/References"
import * as Schema from "effect/Schema"
import { ProjectChecks } from "@effect-ci/cloudflare-dynamic-worker/project-service"
import { LocalIsolateUnavailable, makeLocalProjectChecks } from "@effect-ci/cloudflare-dynamic-worker/local"
import { remoteEventUrl, remoteOrigin, remoteRecords } from "./remote-protocol.ts"
import { environmentApprovalHandler, pendingApprovalOf, promptApproval, type PendingApproval } from "./approvals.ts"
import { cachedAccessToken, readRemoteProfile } from "./remote-auth.ts"
import { readUserConfig, runLogin } from "./login.ts"
import { readProjectOidc, readProjectRemote, resolveRemote } from "./remote-config.ts"
import { remoteCommandDiagnostics, remoteErrorMessage } from "./remote-diagnostics.ts"
import { githubSourceComparison } from "./source-comparison.ts"
import { formatPlanDot, formatPlanMermaid } from "./plan.ts"
import { cliVersion } from "./version.ts"

export type OutputFormat = "json" | "mermaid" | "dot" | "text"
export type ExecutionLocation = "local" | "remote"

export type ActionTarget = () => Effect.Effect<unknown, unknown, any>

export interface Invocation {
  readonly command: "plan" | "run"
  readonly format: OutputFormat
  readonly location: ExecutionLocation
  readonly target?: string
  readonly targets?: ReadonlyArray<string>
  readonly rerunFrom?: string
  /** `-v` (1) or `-vv` (2); remote hosts pass it to the project's CLI. */
  readonly verbose?: 1 | 2
  /** `--force`: skip cache reuse; remote hosts pass it to the project's CLI. */
  readonly force?: true
  readonly workflow: CI.Workflow<unknown>
}

export interface Program {
  readonly requiresTarget?: boolean
  readonly actions?: Readonly<Record<string, unknown>>
  readonly local?: CI.RunConfiguration | ((context: LocalContext) => CI.RunConfiguration)
  readonly remote?: (invocation: Invocation) => Promise<unknown>
  readonly workflow: CI.Workflow<unknown>
}

export interface LocalContext {
  readonly root: string
  readonly workflowPath: string
}

export interface LoadedProgram {
  readonly args: ReadonlyArray<string>
  readonly path: string
  readonly program: Program
}

export const ExitCode = {
  success: 0,
  workflowFailure: 1,
  usage: 2,
  providerUnavailable: 3,
  approval: 4,
} as const

type ExitCode = typeof ExitCode[keyof typeof ExitCode]

class CliFailure extends Error {
  readonly code: string
  readonly exitCode: ExitCode
  readonly details?: unknown

  constructor(
    code: string,
    exitCode: ExitCode,
    message: string,
    details?: unknown,
  ) {
    super(message)
    this.code = code
    this.exitCode = exitCode
    this.details = details
  }
}

const actionTargets = (actions: Program["actions"]): Readonly<Record<string, ActionTarget>> =>
  Object.fromEntries(
    Object.entries(actions ?? {}).filter(
      (entry): entry is [string, ActionTarget] => CIInternal.isAction(entry[1]),
    ),
  )

const agentEnvironment = await determineAgent().catch(() => ({ isAgent: false }))

const detectedFormat = (): OutputFormat => {
  try {
    return agentEnvironment.isAgent ? "json" : "text"
  } catch {
    return "text"
  }
}

interface RemoteRunResponse {
  readonly instanceId: string
  readonly eventsUrl: string
  readonly statusUrl: string
  readonly resultAvailable?: boolean
}

interface WorkflowInstanceEvent {
  readonly type: string
  readonly eventId?: number
  readonly stepName?: string
  readonly attempt?: number
  readonly error?: { readonly message?: string }
  readonly output?: unknown
}

const remoteHeaders = (url: string, token?: string): Headers => {
  const headers = new Headers({ "content-type": "application/json" })

  if (process.env.EFFECT_CI_REMOTE_TOKEN || token) {
    headers.set("authorization", `Bearer ${process.env.EFFECT_CI_REMOTE_TOKEN || token}`)
  }

  if (process.env.CF_ACCESS_TOKEN) {
    headers.set("cf-access-token", process.env.CF_ACCESS_TOKEN)
  } else if (process.env.CF_ACCESS_CLIENT_ID && process.env.CF_ACCESS_CLIENT_SECRET) {
    headers.set("cf-access-client-id", process.env.CF_ACCESS_CLIENT_ID)
    headers.set("cf-access-client-secret", process.env.CF_ACCESS_CLIENT_SECRET)
  } else {
    const access = cachedAccessToken(url)
    if (access) headers.set("cf-access-token", access)
  }

  return headers
}

const git = (root: string, ...args: ReadonlyArray<string>): string =>
  execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim()

const gitOptional = (root: string, ...args: ReadonlyArray<string>): string | undefined => {
  try {
    return git(root, ...args)
  } catch {
    return undefined
  }
}

const cloneUrl = (value: string): string => {
  const githubSsh = value.match(/^git@github\.com:(.+)$/)

  return githubSsh ? `https://github.com/${githubSsh[1]}` : value
}

const describeEvent = (event: WorkflowInstanceEvent): string => {
  const errorMessage = remoteErrorMessage(event.error?.message)
  switch (event.type) {
    case "step_completed": {
      let value = event.output
      if (typeof value === "string") {
        try { value = JSON.parse(value) } catch { /* A non-command step may return plain text. */ }
      }
      const output = value && typeof value === "object"
        ? value as Record<string, unknown>
        : undefined
      let stdout = typeof output?.stdout === "string" ? output.stdout.trimEnd() : ""
      // Older hosts ran the project CLI in JSON mode. Use its existing summary
      // formatter while keeping ordinary command output unchanged.
      if (stdout) {
        try {
          const result = JSON.parse(stdout)
          if (result?.schemaVersion === 1 && result.ok === true && result.plan)
            stdout = CIInternal.formatPlan(result.plan)
        } catch { /* Ordinary command output is text, not a CLI result. */ }
      }
      const stderr = typeof output?.stderr === "string" ? output.stderr.trimEnd() : ""
      const logs = [stdout, stderr].filter(Boolean).join("\n")

      return logs
    }
    case "workflow_completed": return "✓ Workflow completed"
    case "workflow_errored": return `✗ Workflow failed${errorMessage ? `: ${errorMessage}` : ""}`
    case "workflow_terminated": return "✗ Workflow terminated"
    default: return ""
  }
}

const streamRemoteEvents = async (
  response: Response,
  format: OutputFormat,
  events: WorkflowInstanceEvent[],
  cursor: { value?: number },
): Promise<ReadonlyArray<WorkflowInstanceEvent>> => {
  if (!response.ok || !response.body) {
    throw new CliFailure(
      "CI_REMOTE_FAILED",
      ExitCode.providerUnavailable,
      `Could not follow the remote run (${response.status}): ${await response.text()}`,
    )
  }

  for await (const record of remoteRecords(response.body)) {
    const event = record as WorkflowInstanceEvent
    if (typeof event.eventId === "number" && Number.isSafeInteger(event.eventId) && event.eventId >= 0) {
      if (cursor.value !== undefined && event.eventId <= cursor.value) continue
      cursor.value = event.eventId
    }
    events.push(event)
    if (format === "text") {
      const text = describeEvent(event)
      if (text) console.log(text)
    }
    if (["workflow_completed", "workflow_errored", "workflow_terminated"].includes(event.type)) break
  }

  return events
}

const remoteConnection = (root: string) => {
  const configuredRepository = gitOptional(root, "config", "--get", "remote.origin.url")
  const profile = configuredRepository ? readRemoteProfile(cloneUrl(configuredRepository)) : undefined
  const configured = resolveRemote(process.env, profile, readProjectRemote(root), readUserConfig())
  const remoteUrl = configured.url

  if (!remoteUrl) {
    throw new CliFailure(
      "CI_REMOTE_UNAVAILABLE",
      ExitCode.providerUnavailable,
      "No remote endpoint configured. Run effect-ci login https://your-effect-ci-host, set EFFECT_CI_REMOTE_URL in .env.local (or your shell), configure a private remote profile, or export a custom remote runner.",
    )
  }

  if (hasWorkloadIdentity()) {
    const service = new URL(remoteUrl)
    if (!["/", "/api"].includes(service.pathname)) throw new CliFailure("CI_REMOTE_AUTH_REQUIRED", ExitCode.providerUnavailable,
      "Workload authentication requires the hosted service origin, without a demo route prefix")
    return { remoteUrl: service.origin + "/api", headers: new Headers(), accessOnly: false, workload: true,
      requestHeaders: () => workloadHeaders(service.origin) }
  }
  if (process.env.GITHUB_ACTIONS === "true" && !configured.token && !hasWorkloadIdentity())
    throw new CliFailure("CI_REMOTE_AUTH_REQUIRED", ExitCode.providerUnavailable, "GitHub Actions remote authentication requires permissions: id-token: write")
  const headers = remoteHeaders(remoteUrl, configured.token)
  // An Access session or an Access service token (agents) without an API token.
  const accessOnly = !configured.token && (headers.has("cf-access-token") || headers.has("cf-access-client-id"))
  if (accessOnly) headers.delete("authorization")
  if (!configured.token && !accessOnly) {
    throw new CliFailure(
      "CI_REMOTE_AUTH_REQUIRED",
      ExitCode.providerUnavailable,
      `Remote endpoint found, but authentication is missing. For an enrolled Access identity, run effect-ci login ${new URL(remoteUrl).origin}, then effect-ci doctor --remote. Other hosts require your private Effect CI API profile. Keep credentials out of project env files; never use a deployment token.`,
    )
  }

  return { remoteUrl, headers, accessOnly, workload: false, requestHeaders: async () => headers }
}

const remoteCapabilities = async ({ remoteUrl, accessOnly, workload, requestHeaders }: ReturnType<typeof remoteConnection>) => {
  let available: unknown
  try {
    const response = await fetch(`${remoteUrl}/capabilities`, { headers: await requestHeaders(), redirect: "manual", signal: AbortSignal.timeout(15_000) })
    let accessLogin = false
    if ([301,302,303,307,308].includes(response.status)) {
      try {
        const location = new URL(response.headers.get("location") ?? "", remoteUrl)
        accessLogin = location.protocol === "https:" &&
          (/(^|\.)cloudflareaccess\.com$/.test(location.hostname) ||
            (location.origin === new URL(remoteUrl).origin && location.pathname.startsWith("/cdn-cgi/access/")))
      } catch {}
    }
    if (response.status === 401 || response.status === 403 || accessLogin) {
      await response.body?.cancel().catch(() => {})
      throw new CliFailure("CI_REMOTE_AUTH_REQUIRED", ExitCode.providerUnavailable,
        workload ? `Workload authentication was rejected. Grant id-token: write and enable this repository with effect-ci oidc. No run was dispatched.`
          : `Remote authentication needs refreshing. Run effect-ci login ${new URL(remoteUrl).origin}, then effect-ci doctor --remote. Other hosts may require their private API profile. No run was dispatched.`)
    }
    if (response.ok) available = await response.json()
  } catch (error) {
    if (error instanceof CliFailure) throw error
  }
  const descriptor = available as { protocol?: unknown; targets?: unknown; authentication?: unknown; targetDiscovery?: unknown; projectSelection?: unknown; rerun?: unknown } | undefined
  const targets = descriptor?.targets
  if (descriptor?.protocol !== "effect-ci-remote-v1" || !Array.isArray(targets) || targets.length > 16 ||
      targets.some(name => typeof name !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9:._-]{0,63}$/.test(name)) ||
      new Set(targets).size !== targets.length ||
      (descriptor.targetDiscovery !== undefined && descriptor.targetDiscovery !== "project"))
    throw new CliFailure("CI_REMOTE_TARGET_UNAVAILABLE", ExitCode.providerUnavailable,
      "The remote host did not return compatible capabilities. No run was dispatched; check the endpoint and Access login, or update the host.")
  if (accessOnly && (!Array.isArray(descriptor.authentication) ||
    !descriptor.authentication.includes("cloudflare-access-identity")))
    throw new CliFailure("CI_REMOTE_AUTH_REQUIRED", ExitCode.providerUnavailable,
      "This host has not enrolled Access-only remote authentication. Configure its private API profile; no run was dispatched.")
  if (workload && (!Array.isArray(descriptor.authentication) || !descriptor.authentication.includes("github-oidc")))
    throw new CliFailure("CI_REMOTE_AUTH_REQUIRED", ExitCode.providerUnavailable, "This host has not enabled workload identity authentication")
  return { targets: targets as string[],
    ...(descriptor.projectSelection === true ? { projectSelection: true as const } : {}),
    ...(descriptor.rerun === true ? { rerun: true as const } : {}),
    ...(descriptor.targetDiscovery === "project" ? { targetDiscovery: "project" as const } : {}) }
}

const builtInRemote = async (
  invocation: Invocation,
  root: string,
  workflowPath: string,
): Promise<unknown> => {
  const connection = remoteConnection(root)
  const { remoteUrl } = connection

  if (invocation.command !== "run") {
    throw new CliFailure(
      "CI_REMOTE_COMMAND_UNAVAILABLE",
      ExitCode.providerUnavailable,
      "The built-in hosted runner supports `run --remote`; plan locally before dispatching",
    )
  }

  const repository = cloneUrl(git(root, "config", "--get", "remote.origin.url"))
  if (git(root, "status", "--porcelain", "--untracked-files=normal")) {
    throw new CliFailure(
      "CI_REMOTE_DIRTY_WORKTREE",
      ExitCode.usage,
      "Remote execution checks the pushed commit, not local edits. Run locally or commit and push the changes first.",
    )
  }
  const revision = git(root, "rev-parse", "HEAD")
  const repositoryRoot = git(root, "rev-parse", "--show-toplevel")
  const selectedRoot = relative(realpathSync(repositoryRoot), realpathSync(root)).split("\\").join("/") || "."
  const selectedWorkflow = relative(root, workflowPath).split("\\").join("/")
  const workflow = selectedWorkflow === ".cloudflare/ci/workflow.ts" ? undefined
    : selectedWorkflow === ".cloudflare/ci/ci.ts" && !existsSync(workflowPath) ? "." : selectedWorkflow
  const needsSelection = selectedRoot !== "." || Boolean(workflow)
  const capabilities = await remoteCapabilities(connection).catch(error => {
    // Legacy default-only hosts may have no capabilities endpoint.
    if (!needsSelection && error instanceof CliFailure && error.code === "CI_REMOTE_TARGET_UNAVAILABLE") return undefined
    throw error
  })
  const project = capabilities?.projectSelection
    ? { root: selectedRoot, ...(workflow ? { workflow } : {}) } : undefined
  if (needsSelection && !project && (selectedRoot !== "." || capabilities?.targetDiscovery === "project")) {
    throw new CliFailure("CI_REMOTE_TARGET_UNAVAILABLE", ExitCode.providerUnavailable,
      "This host cannot select a project directory or workflow. No run was dispatched; update the host or run locally.")
  }
  const ref = gitOptional(root, "symbolic-ref", "--quiet", "HEAD")
  // A URL override must never inherit another service's machine-profile token.
  const targets = invocation.targets?.length ? invocation.targets : invocation.target ? [invocation.target] : undefined
  if (!targets && !capabilities && (connection.accessOnly || connection.workload)) await remoteCapabilities(connection)
  if (targets) {
    if (targets.length > 16 || targets.some(name => !/^[a-zA-Z0-9][a-zA-Z0-9:._-]{0,63}$/.test(name)))
      throw new CliFailure("CI_USAGE_ERROR", ExitCode.usage, "Select at most 16 bounded remote goal names")
    // Older hosts ignore unknown JSON fields: negotiate BEFORE any POST so a
    // selected-goal invocation can never silently execute the default suite.
    const enrolled = capabilities ?? await remoteCapabilities(connection)
    if (invocation.rerunFrom && !enrolled.rerun)
      throw new CliFailure("CI_REMOTE_TARGET_UNAVAILABLE", ExitCode.providerUnavailable,
        "This host has not enrolled explicit compute reruns. No run was dispatched.")
    if (enrolled.targetDiscovery !== "project" && targets.some(target => !enrolled.targets.includes(target))) {
      throw new CliFailure("CI_REMOTE_TARGET_UNAVAILABLE", ExitCode.providerUnavailable,
        "This host has not enrolled every requested goal. No run was dispatched; update/select a compatible host or run these goals locally.")
    }
  }
  const response = await fetch(`${remoteUrl}/runs`, {
    method: "POST",
    redirect: "error",
    headers: await connection.requestHeaders(),
    body: JSON.stringify({ repository, revision, ...(ref ? { ref } : {}), ...(targets ? { targets } : {}),
      ...(project ? { project } : {}),
      ...(invocation.rerunFrom ? { rerunFrom: invocation.rerunFrom } : {}),
      ...(invocation.verbose ? { verbose: invocation.verbose } : {}),
      ...(invocation.force ? { force: true } : {}) }),
  })

  if (!response.ok) {
    throw new CliFailure(
      "CI_REMOTE_FAILED",
      ExitCode.providerUnavailable,
      `Could not start the remote run (${response.status}): ${await response.text()}`,
    )
  }

  const run = await response.json() as RemoteRunResponse

  if (invocation.format === "text") console.log(`Remote Workflow ${run.instanceId}`)

  return followRemoteRun(connection, invocation.format, run)
}

/** The run waits on the host, not on this process: an interactive terminal may
 * answer; otherwise (or with no answer) it shows where to approve and keeps following. */
const answerApproval = async (
  connection: ReturnType<typeof remoteConnection>,
  format: OutputFormat,
  approval: PendingApproval,
): Promise<void> => {
  const route = new URL(approval.path, connection.remoteUrl)
  if (route.origin !== new URL(connection.remoteUrl).origin) return
  if (format === "text") {
    console.log(`\n⏸ Approval requested: ${approval.title}\n  ${approval.summary}`)
    console.log(`  Approve: POST ${route.href} {"decision":"approved"}${approval.detailsUrl ? `\n  Run: ${approval.detailsUrl}` : ""}`)
  }
  if (format !== "text" || !process.stdin.isTTY || !process.stdout.isTTY) return
  const decision = await promptApproval(approval)
  if (!decision) return console.log("  Left waiting; the run times out as usual.")
  const headers = new Headers(await connection.requestHeaders())
  headers.set("content-type", "application/json")
  headers.set("origin", route.origin)
  const response = await fetch(route, { method: "POST", headers, body: JSON.stringify({ decision }),
    redirect: "error", signal: AbortSignal.timeout(15_000) }).catch(() => undefined)
  await response?.body?.cancel().catch(() => {})
  console.log(response?.ok ? `  ${decision === "approved" ? "Approved" : "Rejected"}.`
    : `  Could not record the decision (${response?.status ?? "no response"}); the run is still waiting.`)
}

const followRemoteRun = async (
  connection: ReturnType<typeof remoteConnection>,
  format: OutputFormat,
  run: RemoteRunResponse,
): Promise<unknown> => {
  const { remoteUrl } = connection
  const events: WorkflowInstanceEvent[] = []
  const cursor: { value?: number } = {}
  let interruptions = 0
  let completedByStatus = false
  const answered = new Set<string>()
  while (true) {
    const eventUrl = new URL(remoteEventUrl(remoteUrl, run.eventsUrl))
    if (cursor.value !== undefined) eventUrl.searchParams.set("cursor", String(cursor.value))
    const before = events.length
    try {
      await streamRemoteEvents(await fetch(eventUrl, {
        headers: await connection.requestHeaders(), redirect: "error", signal: AbortSignal.timeout(30_000),
      }), format, events, cursor)
      if (["workflow_completed", "workflow_errored", "workflow_terminated"].includes(events.at(-1)?.type ?? "")) break
    } catch (error) {
      // Authentication/protocol failures are actionable, not transient disconnects.
      if (error instanceof CliFailure) throw error
      if (error instanceof SyntaxError) {
        throw new CliFailure("CI_REMOTE_FAILED", ExitCode.providerUnavailable,
          "The remote service returned an invalid event record", { instanceId: run.instanceId })
      }
    }
    for (const event of events.slice(before)) {
      const approval = pendingApprovalOf(event)
      if (!approval || answered.has(approval.requestId)) continue
      answered.add(approval.requestId)
      await answerApproval(connection, format, approval)
    }
    // Native subscriptions can omit the workflow terminal event after a step
    // fails. Reconcile the same run; a disconnected stream is not a failure.
    const status = await fetch(remoteEventUrl(remoteUrl, run.statusUrl), {
      headers: await connection.requestHeaders(), redirect: "error", signal: AbortSignal.timeout(15_000),
    }).then(async response => response.ok
      ? await response.json() as { status?: string; error?: { message?: string } }
      : undefined).catch(() => undefined)
    if (status) {
      if (status.status === "errored" || status.status === "terminated") {
        throw new CliFailure("CI_WORKFLOW_FAILED", ExitCode.workflowFailure,
          remoteErrorMessage(status.error?.message) ?? `Remote Workflow ${status.status}`,
          { instanceId: run.instanceId, events, diagnostics: remoteCommandDiagnostics(events) })
      }
      if (status.status === "complete") {
        completedByStatus = true
        if (format === "text") console.log("✓ Workflow completed")
        break
      }
      // A confirmed live run may be quiet for longer than the reconnect budget.
      if (["queued", "running", "waiting", "paused"].includes(status.status ?? "")) interruptions = 0
    }
    if (events.length > before) interruptions = 0
    if (++interruptions > 5) {
      throw new CliFailure("CI_REMOTE_STREAM_ENDED", ExitCode.providerUnavailable,
        "Could not resume remote logs. The Workflow may still be running; inspect its details before dispatching again.",
        { instanceId: run.instanceId, events })
    }
    if (format === "text") console.log("Remote logs disconnected; reconnecting to the same Workflow…")
    await new Promise((resolve) => setTimeout(resolve, Math.min(1000 * interruptions, 5000)))
  }
  const terminal = events.at(-1)

  if (terminal?.type === "workflow_errored" || terminal?.type === "workflow_terminated") {
    throw new CliFailure(
      "CI_WORKFLOW_FAILED",
      ExitCode.workflowFailure,
      describeEvent(terminal),
      { instanceId: run.instanceId, events, diagnostics: remoteCommandDiagnostics(events) },
    )
  }

  if (terminal?.type !== "workflow_completed" && !completedByStatus) {
    throw new CliFailure(
      "CI_REMOTE_STREAM_ENDED",
      ExitCode.providerUnavailable,
      "The remote event stream ended before the Workflow reported a terminal result",
      { instanceId: run.instanceId, events },
    )
  }

  if (run.resultAvailable === true) {
    // Same-origin validation precedes forwarding any execution/Access credential.
    const statusUrl = remoteEventUrl(remoteUrl, run.statusUrl)
    try {
      const response = await fetch(statusUrl, { headers: await connection.requestHeaders(), redirect: "error", signal: AbortSignal.timeout(15_000) })
      if (!response.ok) throw Error("Status unavailable")
      const status = await response.json() as { status?: unknown; output?: unknown }
      if (status.status !== "complete" || !status.output) throw Error("Result unavailable")
      return { ...run, events, output: status.output }
    } catch {
      throw new CliFailure("CI_REMOTE_RESULT_UNAVAILABLE", ExitCode.providerUnavailable,
        "Remote execution completed, but its evidence could not be retrieved. Inspect the same Workflow status; do not dispatch again.",
        { instanceId: run.instanceId, events })
    }
  }
  return { ...run, events }
}

const runPush = async (input: ReadonlyArray<string>, cwd: string, detected: OutputFormat): Promise<void> => {
  const requested = input.find(arg => arg.startsWith("--format="))?.slice("--format=".length)
  if (requested !== undefined && requested !== "text" && requested !== "json")
    throw new CliFailure("CI_USAGE_ERROR", ExitCode.usage, "effect-ci push supports --format=text or --format=json")
  const format: OutputFormat = requested ?? detected
  const args = input.filter(arg => !arg.startsWith("--format="))
  const to = args[0] === "--to" ? args[1] : undefined
  if (args.length > (to ? 2 : 0)) throw new CliFailure("CI_USAGE_ERROR", ExitCode.usage, "Use effect-ci push [--to <git remote>]")
  const root = gitOptional(cwd, "rev-parse", "--show-toplevel")
  if (!root) throw new CliFailure("CI_USAGE_ERROR", ExitCode.usage, "effect-ci push runs inside a Git repository")
  const name = to ?? "cloudflare"
  const remote = remoteConnection(cwd)
  const connection = { ...remote, remoteUrl: remote.remoteUrl.replace(/\/+$/, "") + "/" }
  const branch = gitOptional(root, "symbolic-ref", "--quiet", "--short", "HEAD")
  if (!branch) throw new CliFailure("CI_USAGE_ERROR", ExitCode.usage, "Check out a branch before pushing")
  const log = (line: string) => { if (format === "text") console.log(line) }
  let target = artifactsTarget(root, name)
  if (!target) {
    if (hasGitRemote(root, name)) throw new CliFailure("CI_REMOTE_UNAVAILABLE", ExitCode.providerUnavailable,
      `Git remote "${name}" is not a Cloudflare Artifacts repository`)
    const response = await fetch(new URL("capabilities", connection.remoteUrl), {
      headers: await connection.requestHeaders(), redirect: "error", signal: AbortSignal.timeout(15_000) }).catch(() => undefined)
    const host = response?.ok ? (await response.json() as { artifacts?: { namespace?: unknown; queue?: unknown } }).artifacts : undefined
    if (typeof host?.namespace !== "string" || (host.queue !== undefined && typeof host.queue !== "string"))
      throw new CliFailure("CI_REMOTE_UNAVAILABLE", ExitCode.providerUnavailable, "This host does not accept Artifacts pushes. Update the host, or add an Artifacts remote yourself.")
    const repo = basename(root).toLowerCase().replace(/[^a-z0-9_.-]+/g, "-").replace(/^[^a-z0-9]+/, "").slice(0, 100) || "project"
    try {
      target = setupArtifactsRemote(root, name, repo, { namespace: host.namespace, ...(typeof host.queue === "string" ? { queue: host.queue } : {}) }, branch, log)
    }
    catch (error) {
      throw new CliFailure("CI_REMOTE_AUTH_REQUIRED", ExitCode.providerUnavailable,
        `Could not set up the Artifacts repository (${error instanceof Error ? error.message : String(error)}). Run cf auth login and try again.`)
    }
  }
  const revision = git(root, "rev-parse", "HEAD")
  const pushToken = (fresh: boolean) => {
    try { return artifactsPushToken(target!, fresh) }
    catch (error) {
      throw new CliFailure("CI_REMOTE_AUTH_REQUIRED", ExitCode.providerUnavailable,
        `Could not create an Artifacts push token (${error instanceof Error ? error.message : String(error)}). Run cf auth login, or set EFFECT_CI_ARTIFACTS_TOKEN.`)
    }
  }
  const began = Date.now()
  // The repository's default branch is protected: it moves only to a commit that passed.
  // Only a branch that could be the default one costs the extra remote read.
  const likelyDefault = gitOptional(root, "symbolic-ref", "--quiet", "--short", `refs/remotes/${name}/HEAD`)?.replace(`${name}/`, "")
  if (branch === likelyDefault || (!likelyDefault && ["main", "master"].includes(branch))) {
    const state = readRemoteBranch(root, target, branch, pushToken)
    if (state && (state.defaultBranch ?? branch) === branch) {
      const gated = await landThroughHost({ root, target, connection, format, command: "push", branch, revision, base: state.head, token: state.token, began })
      if (gated) return
    }
  }
  const refspec = `HEAD:refs/heads/${branch}`
  // Git configured with its own Authorization header for this remote needs no token.
  let pushed = gitSendsArtifactsAuth(root, target) && pushToArtifacts(root, target, refspec, undefined) === 0
  if (!pushed) {
    const first = pushToken(false)
    pushed = pushToArtifacts(root, target, refspec, first.token) === 0
    // A cached token may have been revoked: mint once and retry.
    if (!pushed && first.cached) pushed = pushToArtifacts(root, target, refspec, pushToken(true).token) === 0
  }
  if (!pushed)
    throw new CliFailure("CI_REMOTE_FAILED", ExitCode.providerUnavailable, "git push to Artifacts failed; no run was started")
  const pushed_at = Date.now()
  // The host may answer with a passing run of the same files, or a new attempt
  // after a failure; older hosts answer nothing and use the commit's run.
  let instanceId = artifactsRunId(target.repo, revision)
  let reused = false
  // The host named the run: it exists, no need to wait for it to appear.
  let named = false
  // A passing run that already finished comes back with its result.
  let finished: { output: unknown } | undefined
  if (format === "text") console.log(`Waiting for the run of ${revision.slice(0, 7)} on ${connection.remoteUrl}…`)
  // Start the run now: a new event subscription drops its first pushed events.
  // The pushed event, when it arrives, finds the same run and does nothing.
  // Older hosts without this route (404) still start the run from the event.
  for (let attempt = 0; attempt < 5; attempt++) {
    const response = await fetch(new URL("artifacts/runs", connection.remoteUrl), {
      method: "POST", headers: await connection.requestHeaders(),
      body: JSON.stringify({ repo: target.repo, ref: `refs/heads/${branch}`, revision }),
      redirect: "error", signal: AbortSignal.timeout(15_000),
    }).catch(() => undefined)
    const detail = response && !response.ok ? (await response.text().catch(() => "")).trim() : ""
    if (response?.ok) {
      const body = await response.json().catch(() => undefined) as { instanceId?: unknown; reused?: unknown; status?: unknown; output?: unknown } | undefined
      if (body?.status === "complete" && body.output !== undefined) finished = { output: body.output }
      if (typeof body?.instanceId === "string" && /^[A-Za-z0-9_-]{1,100}$/.test(body.instanceId)) { instanceId = body.instanceId; named = true }
      reused = body?.reused === true
    }
    if (response?.status === 401 || response?.status === 403)
      throw new CliFailure("CI_REMOTE_AUTH_REQUIRED", ExitCode.providerUnavailable, "The host rejected this login; the push succeeded, but its run cannot be started or followed")
    if (response?.status === 400)
      throw new CliFailure("CI_REMOTE_FAILED", ExitCode.providerUnavailable, `The push succeeded, but the host could not start its run: ${detail}`, { instanceId })
    // 409: the host does not see the pushed ref yet. 5xx or no response: transient.
    if (response?.ok || response?.status === 404 || attempt === 4) break
    await new Promise(resolve => setTimeout(resolve, 1000 * (attempt + 1)))
  }
  const run: RemoteRunResponse = { instanceId, eventsUrl: `runs/${instanceId}/events`, statusUrl: `runs/${instanceId}`, resultAvailable: true }
  if (reused && format === "text") console.log(`The same files already passed in ${instanceId}`)
  const deadline = Date.now() + 60_000
  while (!named) {
    const response = await fetch(remoteEventUrl(connection.remoteUrl, run.statusUrl), {
      headers: await connection.requestHeaders(), redirect: "error", signal: AbortSignal.timeout(15_000),
    }).catch(() => undefined)
    if (response?.status === 401 || response?.status === 403)
      throw new CliFailure("CI_REMOTE_AUTH_REQUIRED", ExitCode.providerUnavailable, "The host rejected this login; the push succeeded, but its run cannot be followed")
    if (response?.ok) break
    await response?.body?.cancel().catch(() => {})
    if (Date.now() > deadline)
      throw new CliFailure("CI_REMOTE_FAILED", ExitCode.providerUnavailable,
        `The push succeeded, but no run started for ${revision} within 60 seconds. Check the Artifacts event subscription for ${target.namespace}/${target.repo}.`, { instanceId })
    await new Promise(resolve => setTimeout(resolve, 1000))
  }
  const started_at = Date.now()
  if (format === "text") console.log(`Remote Workflow ${instanceId}`)
  // The host answered with a run that already passed for these files (its id names the commit).
  if (reused && format === "text") console.log(`✓ These files already passed in ${instanceId.split("-").at(-1)?.slice(0, 7)}`)
  if (finished && format === "text") console.log("✓ Workflow completed")
  const result = finished ? { ...run, events: [], output: finished.output } : await followRemoteRun(connection, format, run)
  // Where the time went: the git push, the host choosing the run, then the run's result.
  const timings = { pushMs: pushed_at - began, startMs: started_at - pushed_at, resultMs: Date.now() - started_at }
  if (format === "json") console.log(JSON.stringify({ schemaVersion: 1, ok: true, command: "push", revision, ...(reused ? { reused } : {}), timings, result }))
}

type PushToken = (fresh: boolean) => { readonly token: string; readonly cached: boolean }

/** The remote's default branch and where `branch` is, read with the same credentials a push uses. */
const readRemoteBranch = (root: string, target: ArtifactsTarget, branch: string, pushToken: PushToken) => {
  if (gitSendsArtifactsAuth(root, target)) {
    const state = remoteBranch(root, target, branch, undefined)
    if (state) return { ...state, token: undefined }
  }
  const first = pushToken(false)
  const state = remoteBranch(root, target, branch, first.token)
  if (state) return { ...state, token: first.token }
  if (!first.cached) return undefined
  const fresh = pushToken(true)
  const retried = remoteBranch(root, target, branch, fresh.token)
  return retried ? { ...retried, token: fresh.token } : undefined
}

interface MergeAnswer {
  readonly merged?: true
  readonly already?: true
  readonly checking?: true
  readonly reused?: true
  readonly instanceId?: string
  readonly error?: string
  readonly head?: string
}

/** Move a protected branch through the host: park the commit on a candidate ref,
 * let the host answer it with a passing run (its own, or one of the same files),
 * and let the host move the branch with a compare-and-swap from `base`.
 * Returns false when the host predates gated branches (the caller pushes as before). */
const landThroughHost = async (options: {
  readonly root: string
  readonly target: ArtifactsTarget
  readonly connection: ReturnType<typeof remoteConnection>
  readonly format: OutputFormat
  readonly command: "push" | "merge"
  readonly branch: string
  readonly revision: string
  readonly base: string
  readonly token: string | undefined
  readonly began: number
}): Promise<boolean> => {
  const { root, target, connection, format, command, branch, revision, base, token, began } = options
  const short = (sha: string) => sha.slice(0, 7)
  const zeros = "0".repeat(40)
  if (base !== zeros && base !== revision && gitOptional(root, "cat-file", "-e", `${base}^{commit}`) === undefined)
    fetchRevision(root, target, base, token)
  if (base !== zeros && base !== revision && gitOptional(root, "merge-base", "--is-ancestor", base, revision) === undefined)
    throw new CliFailure("CI_BRANCH_MOVED", ExitCode.workflowFailure,
      `${branch} is at ${short(base)}, which ${short(revision)} does not contain. Rebase onto it (git pull --rebase ${remoteNameFor(root, target) ?? "<remote>"} ${branch}) and try again.`)
  if (pushToArtifacts(root, target, `${revision}:${candidateRef(revision)}`, token, format !== "text") !== 0)
    throw new CliFailure("CI_REMOTE_FAILED", ExitCode.providerUnavailable, "git push to Artifacts failed; nothing was merged")
  const pushedAt = Date.now()
  const ask = async (instanceId?: string): Promise<{ status: number; body: MergeAnswer }> => {
    for (let attempt = 0; ; attempt++) {
      const response = await fetch(new URL("artifacts/merges", connection.remoteUrl), {
        method: "POST", headers: await connection.requestHeaders(),
        body: JSON.stringify({ repo: target.repo, branch, revision, base, ...(instanceId ? { instanceId } : {}) }),
        redirect: "error", signal: AbortSignal.timeout(30_000),
      }).catch(() => undefined)
      if (response && response.status < 500) {
        const text = await response.text()
        let body: MergeAnswer
        try { body = JSON.parse(text) as MergeAnswer } catch { body = { error: text.trim() } }
        return { status: response.status, body }
      }
      if (attempt === 4) throw new CliFailure("CI_REMOTE_FAILED", ExitCode.providerUnavailable, `The host could not check ${short(revision)} for ${branch}; ${branch} was not updated`)
      await new Promise(resolve => setTimeout(resolve, 1000 * (attempt + 1)))
    }
  }
  if (format === "text") console.log(`Checking ${short(revision)} before ${branch} moves (${branch} is at ${base === zeros ? "nothing yet" : short(base)})…`)
  let answer = await ask()
  if (answer.status === 404 && !answer.body.instanceId) return false
  const refuse = (answer: { status: number; body: MergeAnswer }): never => {
    if (answer.status === 401 || answer.status === 403)
      throw new CliFailure("CI_REMOTE_AUTH_REQUIRED", ExitCode.providerUnavailable, "The host rejected this login; nothing was merged")
    if (answer.body.error === "moved")
      throw new CliFailure("CI_BRANCH_MOVED", ExitCode.workflowFailure,
        `${branch} moved to ${short(answer.body.head ?? "")} while ${short(revision)} was checked; ${branch} was not updated. Rebase onto it and try again.`)
    if (answer.body.error === "not-fast-forward")
      throw new CliFailure("CI_BRANCH_MOVED", ExitCode.workflowFailure, `${short(revision)} does not contain ${branch} (${short(base)}). Rebase onto it and try again.`)
    if (answer.body.error === "failed")
      throw new CliFailure("CI_WORKFLOW_FAILED", ExitCode.workflowFailure, `Checks failed for ${short(revision)} (${answer.body.instanceId}); ${branch} was not updated`)
    throw new CliFailure("CI_REMOTE_FAILED", ExitCode.providerUnavailable, `The host refused the merge (${answer.status}): ${answer.body.error ?? ""}`)
  }
  let followed: unknown
  if (answer.status === 202 && answer.body.instanceId) {
    const instanceId = answer.body.instanceId
    if (format === "text") console.log(`Remote Workflow ${instanceId}`)
    try {
      followed = await followRemoteRun(connection, format, { instanceId, eventsUrl: `runs/${instanceId}/events`, statusUrl: `runs/${instanceId}`, resultAvailable: true })
    } catch (error) {
      if (error instanceof CliFailure && error.code === "CI_WORKFLOW_FAILED")
        throw new CliFailure(error.code, error.exitCode, `${error.message}\n${branch} was not updated: ${short(revision)} did not pass`, error.details)
      throw error
    }
    answer = await ask(instanceId)
  }
  if (!(answer.status === 200 && answer.body.merged)) refuse(answer)
  // Git's view of the remote follows the host's move.
  const remoteName = remoteNameFor(root, target)
  if (remoteName) gitOptional(root, "update-ref", `refs/remotes/${remoteName}/${branch}`, revision)
  const reused = answer.body.reused === true
  if (format === "text") {
    if (answer.body.already) console.log(`✓ ${branch} is already at ${short(revision)}`)
    else console.log(`✓ ${branch} → ${short(revision)}${reused ? ` (these files already passed in ${answer.body.instanceId}; nothing ran)` : ""}`)
  }
  const timings = { pushMs: pushedAt - began, gateMs: Date.now() - pushedAt }
  if (format === "json") console.log(JSON.stringify({ schemaVersion: 1, ok: true, command, branch, revision, base, merged: true,
    instanceId: answer.body.instanceId, ...(reused ? { reused } : {}), ...(answer.body.already ? { already: true } : {}), timings,
    ...(followed !== undefined ? { result: followed } : {}) }))
  return true
}

/** The local name of the Git remote at `target`, when there is one. */
const remoteNameFor = (root: string, target: ArtifactsTarget): string | undefined =>
  (gitOptional(root, "remote") ?? "").split("\n").find(name => name && gitOptional(root, "remote", "get-url", name) === target.remote)

/** `effect-ci merge [--squash] [--into <branch>] [--to <remote>]`: land the current
 * branch on the protected branch through the host. Fast-forward by default;
 * `--squash` lands one new commit with the same files, which a passing run of
 * this branch already answers. */
const runMerge = async (input: ReadonlyArray<string>, cwd: string, detected: OutputFormat): Promise<void> => {
  const { values } = (() => {
    try {
      return parseArgs({ args: [...input], options: { format: { type: "string" }, squash: { type: "boolean" },
        into: { type: "string" }, to: { type: "string" }, message: { type: "string", short: "m" } }, allowPositionals: false })
    } catch (error) {
      throw new CliFailure("CI_USAGE_ERROR", ExitCode.usage, `${error instanceof Error ? error.message : error}. Use effect-ci merge [--squash] [-m <message>] [--into <branch>] [--to <git remote>]`)
    }
  })()
  if (values.format !== undefined && values.format !== "text" && values.format !== "json")
    throw new CliFailure("CI_USAGE_ERROR", ExitCode.usage, "effect-ci merge supports --format=text or --format=json")
  const format: OutputFormat = (values.format as OutputFormat | undefined) ?? detected
  const root = gitOptional(cwd, "rev-parse", "--show-toplevel")
  if (!root) throw new CliFailure("CI_USAGE_ERROR", ExitCode.usage, "effect-ci merge runs inside a Git repository")
  const name = values.to ?? "cloudflare"
  const target = artifactsTarget(root, name)
  if (!target) throw new CliFailure("CI_USAGE_ERROR", ExitCode.usage, `Git remote "${name}" is not a Cloudflare Artifacts repository; run effect-ci push first`)
  const remote = remoteConnection(cwd)
  const connection = { ...remote, remoteUrl: remote.remoteUrl.replace(/\/+$/, "") + "/" }
  const began = Date.now()
  const pushToken: PushToken = fresh => {
    try { return artifactsPushToken(target, fresh) }
    catch (error) {
      throw new CliFailure("CI_REMOTE_AUTH_REQUIRED", ExitCode.providerUnavailable,
        `Could not create an Artifacts push token (${error instanceof Error ? error.message : String(error)}). Run cf auth login, or set EFFECT_CI_ARTIFACTS_TOKEN.`)
    }
  }
  const probe = readRemoteBranch(root, target, values.into ?? "HEAD", pushToken)
  const into = values.into ?? probe?.defaultBranch
  if (!into) throw new CliFailure("CI_REMOTE_UNAVAILABLE", ExitCode.providerUnavailable, `Could not read ${name}'s default branch; pass --into <branch>`)
  const state = values.into ? probe : readRemoteBranch(root, target, into, pushToken)
  if (!state) throw new CliFailure("CI_REMOTE_UNAVAILABLE", ExitCode.providerUnavailable, `Could not read ${name}/${into}`)
  const head = git(root, "rev-parse", "HEAD")
  const current = gitOptional(root, "symbolic-ref", "--quiet", "--short", "HEAD")
  if (current === into) throw new CliFailure("CI_USAGE_ERROR", ExitCode.usage, `You are on ${into}: effect-ci push lands it through the host`)
  let revision = head
  if (values.squash && state.head !== "0".repeat(40)) {
    if (gitOptional(root, "cat-file", "-e", `${state.head}^{commit}`) === undefined) fetchRevision(root, target, state.head, state.token)
    if (gitOptional(root, "merge-base", "--is-ancestor", state.head, head) === undefined)
      throw new CliFailure("CI_BRANCH_MOVED", ExitCode.workflowFailure,
        `${into} is at ${state.head.slice(0, 7)}, which ${current ?? "HEAD"} does not contain. Rebase onto it (git pull --rebase ${name} ${into}) and try again.`)
    if (state.head === head) throw new CliFailure("CI_USAGE_ERROR", ExitCode.usage, `Nothing to merge: ${into} is already at ${head.slice(0, 7)}`)
    const subjects = git(root, "log", "--format=* %s", `${state.head}..${head}`)
    const message = values.message ?? `${current ?? head.slice(0, 7)}\n\n${subjects}`
    // Same files as HEAD, one commit on top of the branch: a passing run of HEAD answers it by tree.
    revision = execFileSync("git", ["commit-tree", `${head}^{tree}`, "-p", state.head, "-F", "-"], { cwd: root, input: message, encoding: "utf8" }).trim()
  }
  await landThroughHost({ root, target, connection, format, command: "merge", branch: into, revision, base: state.head, token: state.token, began })
    .then(gated => { if (!gated) throw new CliFailure("CI_REMOTE_UNAVAILABLE", ExitCode.providerUnavailable, "This host cannot merge yet; update the host") })
}

interface ParsedInvocation {
  readonly command: "list" | "plan" | "run" | "doctor"
  readonly format: OutputFormat
  readonly help: boolean
  readonly location: ExecutionLocation
  readonly target?: string
  readonly targets: ReadonlyArray<string>
  readonly rerunFrom?: string
  /** Number of `-v` flags: 1 logs step details, 2 or more also logs debug details. */
  readonly verbose: number
  readonly force: boolean
}

interface StepLog {
  readonly step?: string
  readonly level: string
  readonly message: string
}

// Text goes to stderr, prefixed with the step; JSON collects entries for the document.
const stepLogger = (sink: (log: StepLog) => void) => Logger.layer([Logger.make(options => {
  const step = options.fiber.getRef(CurrentLogAnnotations)["ci.step"]
  const messages = Array.isArray(options.message) ? options.message : [options.message]
  sink({
    ...(step === undefined ? {} : { step: String(step) }),
    level: options.logLevel,
    message: messages.map(message => typeof message === "string" ? message : JSON.stringify(message)).join(" "),
  })
})])

const printStepLog = (log: StepLog) => {
  process.stderr.write(`${log.step === undefined ? "" : `[${log.step}] `}${log.message}\n`)
}

const parseInvocation = (
  args: ReadonlyArray<string>,
  onFormat?: (format: OutputFormat) => void,
  root?: string,
): ParsedInvocation => {
  let parsed: ReturnType<typeof parseArgs>

  try {
    parsed = parseArgs({
      args: [...args],
      allowPositionals: true,
      options: {
        format: { short: "f", type: "string" },
        agent: { type: "boolean" },
        help: { short: "h", type: "boolean" },
        local: { type: "boolean" },
        remote: { type: "boolean" },
        "rerun-from": { type: "string" },
        verbose: { short: "v", type: "boolean", multiple: true },
        force: { type: "boolean" },
      },
      strict: true,
    })
  } catch (error) {
    throw new CliFailure(
      "CI_USAGE_ERROR",
      ExitCode.usage,
      error instanceof Error ? error.message : String(error),
    )
  }

  const format = parsed.values.format ?? (parsed.values.agent ? "json" : detectedFormat())

  if (format !== "json" && format !== "mermaid" && format !== "dot" && format !== "text") {
    throw new CliFailure(
      "CI_USAGE_ERROR",
      ExitCode.usage,
      `Unknown output format: ${format}. Expected text, json, mermaid, or dot.`,
    )
  }

  // Retain an explicit output contract even if later semantic validation fails.
  onFormat?.(format)

  if (parsed.values.local && parsed.values.remote) {
    throw new CliFailure(
      "CI_USAGE_ERROR",
      ExitCode.usage,
      "--local and --remote are mutually exclusive",
    )
  }

  const [first] = parsed.positionals
  const command = first === "list" || first === "plan" || first === "run" || first === "doctor"
    ? first
    : "run"
  const requested = command === "run" && first && first !== "run"
    ? parsed.positionals
    : parsed.positionals.slice(1)
  if (requested.length > 32) throw new CliFailure(
    "CI_USAGE_ERROR", ExitCode.usage, "Select at most 32 action targets",
  )
  const targets = [...new Set(requested)]
  const target = targets.length === 1 ? targets[0] : undefined
  const rerunFrom = parsed.values["rerun-from"]
  if (rerunFrom !== undefined && (command !== "run" || !parsed.values.remote || targets.length === 0 ||
    !Schema.is(Schema.String.check(Schema.isUUID(undefined)))(rerunFrom)))
    throw new CliFailure("CI_USAGE_ERROR", ExitCode.usage,
      `Use effect-ci run <compute goals...> --remote --rerun-from <run UUID>`)
  if (parsed.values.force && (command !== "run" || rerunFrom !== undefined))
    throw new CliFailure("CI_USAGE_ERROR", ExitCode.usage,
      "--force only applies to effect-ci run, and cannot be combined with --rerun-from")

  if (command === "doctor" && (!parsed.values.remote || targets.length || format === "mermaid" || format === "dot"))
    throw new CliFailure("CI_USAGE_ERROR", ExitCode.usage, `Use effect-ci doctor --remote [--format=text|json]; it checks access without running work`)

  if (command === "list" && targets.length) {
    throw new CliFailure(
      "CI_USAGE_ERROR",
      ExitCode.usage,
      "list does not accept a target",
    )
  }

  const enrollment = command === "run" && !parsed.values.help && !parsed.values.local && !parsed.values.remote && root
    ? readProjectOidc(root) : undefined
  const location = parsed.values.remote || (typeof enrollment?.issuer === "string" && typeof enrollment.repository === "string")
    ? "remote" : "local"

  return {
    command,
    format,
    help: parsed.values.help === true,
    location,
    targets,
    verbose: (parsed.values.verbose as boolean[] | undefined)?.length ?? 0,
    force: parsed.values.force === true,
    ...(rerunFrom ? { rerunFrom } : {}),
    ...(target ? { target } : {}),
  }
}

const help = (workflowId: string): string => `Effect CI: ${workflowId}

Usage:
  effect-ci setup [--name <worker>]  Deploy or update your Effect CI host on Cloudflare (after cf auth login)
  effect-ci setup --plan            Preview infrastructure changes
  effect-ci login [url]             Sign in to your Effect CI host (Cloudflare Access) and remember it
  effect-ci push [--to <git remote>]  Push HEAD to Cloudflare Artifacts and follow its CI run
                                    (on the default branch: it moves only once the commit passed)
  effect-ci merge [--squash] [-m <message>] [--into <branch>] [--to <git remote>]
                                    Land this branch on the default branch, only once it passed
  effect-ci oidc [--service https://your-ci-host]
  effect-ci oidc -- <deploy command>
  effect-ci                         Show this help and project targets
  effect-ci --version [-v]          Print the running effect-ci version (-v: which install runs)
  effect-ci run [targets...] [--local|--remote] [--force] [--format=text|json]
  effect-ci run <compute goals...> --remote --rerun-from <run UUID>
  effect-ci plan [targets...] [--local|--remote] [--format=text|json|mermaid|dot]
  effect-ci list [--format=text|json]
  effect-ci doctor --remote [--format=text|json]
  effect-ci run path/to/workflow.ts [target]
  effect-ci --workflow path/to/workflow.ts [run|plan|list] [target]
  effect-ci --workflow path/to/package [run|plan|list] [target]
  effect-ci run --remote --env-file path/to/.env.production

Commands:
  oidc    Enable repository deployment, or run a command with temporary credentials
  run     Execute the default workflow, or fan out to the selected exported actions
  plan    Resolve the graph without executing commands
  list    List runnable commands for this project

Examples:
  effect-ci run                     Execute the whole default workflow
  effect-ci run test build          Run both goals with their shared dependencies
  effect-ci run build -v            Also log step details (stderr, or "logs" in JSON); -vv adds debug
  effect-ci run deploy --force      Skip cache reuse, including Vite+ task caches
  effect-ci plan                    Inspect the whole workflow without executing
  effect-ci plan --format=mermaid    Print its Mermaid graph
  effect-ci plan --format=dot        Print its Graphviz DOT graph
  effect-ci list                    Discover exact commands to run
  AI_AGENT=demo effect-ci list       Preview automatic agent-friendly JSON

Without an explicit path, effect-ci discovers .cloudflare/ci/workflow.ts or an empty
ci.ts marker from the current directory or one of its parents. Help never initializes
a project. Auto-discovered scripts and Vite+ tasks require an explicit action name.
A named local run can initialize the CI marker.
Run defaults to remote after OIDC enrollment; --local runs working-tree edits.
List and plan stay local. Remote failures never fall back to local execution.
A global effect-ci runs the project's own installed effect-ci when there is one
(except setup); --no-local or EFFECT_CI_NO_LOCAL=1 keeps the global CLI.
Output defaults to JSON for a directly detected coding agent and text otherwise.
Detection uses @vercel/detect-agent, including AI_AGENT and tool-specific signals.
No agent flag is needed. An explicit --format always wins.`

const workflowNames = [
  "workflow.ts",
  "workflow.mts",
  "workflow.js",
  "workflow.mjs",
  "ci.ts",
  "ci.mts",
  "ci.js",
  "ci.mjs",
] as const
const findWorkflow = (cwd: string): string | undefined => {
  let directory = resolve(cwd)

  while (true) {
    for (const name of workflowNames) {
      const candidate = join(directory, ".cloudflare", "ci", name)
      if (existsSync(candidate)) return candidate
    }

    const parent = dirname(directory)
    if (parent === directory) return undefined
    directory = parent
  }
}

const looksLikeWorkflowPath = (value: string): boolean =>
  value.includes("/") || value.includes("\\") || /\.(?:[cm]?[jt]s)$/.test(value)

const extractWorkflow = (
  args: ReadonlyArray<string>,
  cwd: string,
): { readonly args: ReadonlyArray<string>; readonly path: string } => {
  const remaining = [...args]
  let explicit: string | undefined

  for (let index = 0; index < remaining.length; index += 1) {
    const argument = remaining[index]

    if (argument === "--workflow") {
      explicit = remaining[index + 1]
      if (!explicit) {
        throw new CliFailure(
          "CI_USAGE_ERROR",
          ExitCode.usage,
          "--workflow requires a path",
        )
      }
      remaining.splice(index, 2)
      break
    }

    if (argument?.startsWith("--workflow=")) {
      explicit = argument.slice("--workflow=".length)
      remaining.splice(index, 1)
      break
    }
  }

  if (!explicit) {
    const positional = remaining.findIndex((argument, index) =>
      argument !== undefined &&
      !argument.startsWith("-") &&
      !(index === 0 && ["list", "plan", "run"].includes(argument)) &&
      looksLikeWorkflowPath(argument)
    )

    if (positional >= 0) {
      explicit = remaining[positional]
      remaining.splice(positional, 1)
    }
  }

  const path = explicit ? resolve(cwd, explicit) : findWorkflow(cwd)

  if (!path || !existsSync(path)) {
    throw new CliFailure(
      "CI_WORKFLOW_NOT_FOUND",
      ExitCode.usage,
      explicit
        ? `Workflow not found: ${resolve(cwd, explicit)}`
        : `No .cloudflare/ci/workflow.ts found from ${resolve(cwd)}`,
    )
  }

  return { args: remaining, path }
}

export const loadProgram = async (
  args: ReadonlyArray<string> = process.argv.slice(2),
  cwd: string = process.cwd(),
): Promise<LoadedProgram> => {
  const selected = extractWorkflow(args, cwd)
  // A runner may select a marker-free package directory explicitly. Keep its
  // inferred workflow's working root identical to ordinary local discovery.
  if (lstatSync(selected.path).isDirectory()) {
    return { args: selected.args, path: join(selected.path, ".cloudflare/ci/ci.ts"),
      program: inferJavaScriptProgram(selected.path) }
  }
  // Empty markers also work in CommonJS packages, where import otherwise yields default {}.
  if (basename(selected.path).startsWith("ci.") && readFileSync(selected.path, "utf8").trim() === "") {
    return { args: selected.args, path: selected.path,
      program: inferJavaScriptProgram(projectRoot(selected.path)) }
  }
  const module = await import(pathToFileURL(selected.path).href) as Readonly<Record<string, unknown>> & {
    readonly default?: CI.Workflow<unknown>
    readonly local?: CI.RunConfiguration | ((context: LocalContext) => CI.RunConfiguration)
    readonly remote?: Program["remote"]
  }

  if (!module.default && basename(selected.path).startsWith("ci.")) {
    return {
      args: selected.args,
      path: selected.path,
      program: inferJavaScriptProgram(projectRoot(selected.path)),
    }
  }

  if (!module.default) {
    throw new CliFailure(
      "CI_WORKFLOW_INVALID",
      ExitCode.usage,
      `${selected.path} must default-export a CI workflow`,
    )
  }

  return {
    args: selected.args,
    path: selected.path,
    program: {
      actions: module,
      ...(module.local ? { local: module.local } : {}),
      ...(module.remote ? { remote: module.remote } : {}),
      workflow: module.default,
    },
  }
}

const inferJavaScriptProgram = (root: string): Program => {
  const manifestPath = join(root, "package.json")

  if (!existsSync(manifestPath)) {
    throw new CliFailure(
      "CI_ZERO_CONFIG_UNSUPPORTED",
      ExitCode.usage,
      `Zero-config CI requires a package.json at ${manifestPath}`,
    )
  }

  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
    readonly name?: string
    readonly scripts?: Readonly<Record<string, string>>
    readonly dependencies?: Readonly<Record<string, string>>
    readonly devDependencies?: Readonly<Record<string, string>>
  }
  let tasks: ReturnType<typeof vitePlusTasks> = { names: [], dependencies: {} }
  if (manifest.dependencies?.["vite-plus"] || manifest.devDependencies?.["vite-plus"]) {
    try { tasks = vitePlusTasks(root) }
    catch (error) {
      throw new CliFailure("CI_VITE_PLUS_CONFIG_INVALID", ExitCode.usage,
        `Cannot discover Vite+ tasks. Install project dependencies and check vite.config.ts. ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  const names = [...Object.keys(manifest.scripts ?? {}), ...tasks.names]

  if (names.length === 0) {
    throw new CliFailure(
      "CI_ZERO_CONFIG_NO_TASKS",
      ExitCode.usage,
      "Zero-config CI found no package.json scripts or Vite+ run.tasks",
    )
  }

  return CI.fromPackageJson(manifest, {
    tasks: tasks.names,
    taskDependencies: tasks.dependencies,
  })
}

/** Explicit local execution opts this package into script discovery, never remote or plan. */
export const initializeJavaScriptProject = (
  args: ReadonlyArray<string>,
  cwd: string,
): string | undefined => {
  if (findWorkflow(cwd) || args.some((arg) =>
    arg === "--workflow" || arg.startsWith("--workflow=") || looksLikeWorkflowPath(arg)
  )) return undefined
  const invocation = parseInvocation(args, undefined, cwd)
  if (invocation.help || invocation.command !== "run" || invocation.location !== "local") return undefined
  // Validate the explicit selection before loading config or writing a marker.
  requireAction(invocation.targets)
  const program = inferJavaScriptProgram(resolve(cwd))
  selectedWorkflow(program, invocation.targets)
  for (const directory of [join(cwd, ".cloudflare"), join(cwd, ".cloudflare", "ci")]) {
    if (existsSync(directory)) {
      const entry = lstatSync(directory)
      if (!entry.isDirectory() || entry.isSymbolicLink()) {
        throw new CliFailure("CI_INITIALIZATION_UNSAFE", ExitCode.usage,
          "Zero-config initialization requires ordinary project-owned directories")
      }
    } else {
      mkdirSync(directory)
    }
  }
  const marker = join(cwd, ".cloudflare", "ci", "ci.ts")
  writeFileSync(marker, "", { flag: "wx" })
  return marker
}

const printJson = (value: unknown): void => {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`)
}

const projectRoot = (workflowPath: string): string =>
  basename(dirname(workflowPath)) === "ci" && basename(dirname(dirname(workflowPath))) === ".cloudflare"
    ? resolve(dirname(workflowPath), "../..")
    : dirname(workflowPath)

/** With a `cloudflare` Artifacts remote and a signed-in host (login or Access service
 * token), passing `reuse: true` checks are submitted to the host for receipts. */
const hostReceipts = (root: string): CI.CheckCache | undefined => {
  if (process.env.EFFECT_CI_RECEIPTS === "0") return undefined
  const target = artifactsTarget(root, "cloudflare")
  if (!target) return undefined
  try {
    const connection = remoteConnection(root)
    if (connection.workload || !connection.accessOnly) return undefined
    return receiptCheckCache({ url: new URL(connection.remoteUrl).origin, repo: target.repo, headers: connection.requestHeaders })
  } catch {
    return undefined
  }
}

const defaultLocalOptions = (workflowPath: string): CI.RunConfiguration => {
  const event = (process.env.EFFECT_CI_EVENT ?? process.env.GITHUB_EVENT_NAME) as CI.WorkflowEventName | undefined
  const revision = process.env.EFFECT_CI_REVISION ?? process.env.GITHUB_SHA
  const repository = process.env.GITHUB_REPOSITORY
  let payload: unknown
  try {
    const path = process.env.GITHUB_EVENT_PATH
    if (path && lstatSync(path).isFile() && lstatSync(path).size <= 4_194_304)
      payload = JSON.parse(readFileSync(path, "utf8"))
  } catch { /* Missing metadata cannot authorize skipping work. */ }
  const comparison = process.env.EFFECT_CI_BASE_REVISION
    ? { base: process.env.EFFECT_CI_BASE_REVISION, ...(revision ? { head: revision } : {}) }
    : githubSourceComparison(event ?? "workflow_dispatch", payload, revision)
  const approval = environmentApprovalHandler()

  const checkCache = environmentCheckCache(projectRoot(workflowPath)) ?? hostTrustedCheckCache() ??
    hostReceipts(projectRoot(workflowPath))

  return {
    approval,
    ...(checkCache ? { checkCache } : {}),
    env: process.env.NODE_ENV ?? (process.env.CI ? "test" : "development"),
    event: {
      type: event ?? "workflow_dispatch",
      ...(comparison ? { comparison } : {}),
      ...(process.env.GITHUB_REF ? { ref: process.env.GITHUB_REF } : {}),
      ...(revision ? { revision } : {}),
      ...(repository && revision
        ? {
            source: {
              kind: "git",
              repository: `https://github.com/${repository}.git`,
              revision,
            },
          }
        : {}),
    },
    source: {
      checkout: Effect.sync(() => CI.Workspace.local(projectRoot(workflowPath))),
      reference: { kind: "local", path: projectRoot(workflowPath) },
    },
  }
}

const classifyFailure = (error: unknown): CliFailure => {
  if (error instanceof CliFailure) return error
  if (error instanceof LocalIsolateUnavailable) return new CliFailure(error.code, ExitCode.providerUnavailable, error.message)

  if (error instanceof CI.ApprovalError) {
    return new CliFailure(
      error.decision === "rejected" ? "CI_APPROVAL_REJECTED" : "CI_APPROVAL_UNAVAILABLE",
      ExitCode.approval,
      error.message,
      { decision: error.decision, stepId: error.stepId },
    )
  }

  if (error instanceof CIInternal.CommandCheckpointError || error instanceof CIInternal.CommandExecutionError) {
    return new CliFailure("CI_COMMAND_OUTCOME_UNKNOWN", ExitCode.workflowFailure, error.message, {
      command: error.command, cwd: error.cwd, stepId: error.stepId,
      stage: error.stage, processExitCode: null, effects: error.effects,
      ...(error instanceof CIInternal.CommandCheckpointError && error.checkpoint ? { checkpoint: error.checkpoint } : {}),
    })
  }

  if (error instanceof CI.CommandError) {
    return new CliFailure(
      "CI_COMMAND_FAILED",
      ExitCode.workflowFailure,
      error.message,
      {
        command: error.command,
        cwd: error.cwd,
        exitCode: error.exitCode,
        stepId: error.stepId,
        ...(error.output ? { output: error.output } : error.details ? { output: { text: error.details } } : {}),
      },
    )
  }

  if (error instanceof CI.SecretError) {
    return new CliFailure(
      "CI_SECRET_MISSING",
      ExitCode.workflowFailure,
      error.message,
      { name: error.secret },
    )
  }

  if (error instanceof CI.RollbackError) {
    return new CliFailure(
      "CI_ROLLBACK_FAILED",
      ExitCode.workflowFailure,
      error.message,
      { stepId: error.stepId },
    )
  }

  return new CliFailure(
    "CI_WORKFLOW_FAILED",
    ExitCode.workflowFailure,
    error instanceof Error ? error.message : String(error),
  )
}

const requireAction = (targets: ReadonlyArray<string>): void => {
  if (!targets.length) throw new CliFailure("CI_ACTION_REQUIRED", ExitCode.usage,
    "Choose an action: effect-ci run <action>. Use effect-ci list to see available actions.")
}

const selectedWorkflow = (
  program: Program,
  targets: ReadonlyArray<string>,
): CI.Workflow<unknown> => {
  if (!targets.length) return program.workflow
  const available = actionTargets(program.actions)
  // Validate the entire selection before constructing or executing any action.
  const actions = targets.map(target => {
    const action = available[target]
    if (!action) throw new CliFailure(
      "CI_UNKNOWN_TARGET", ExitCode.usage, `Unknown action target: ${target}${Object.keys(available).length === 0
        ? ". No exported actions were found; export CI actions from your workflow to select them by name." : ""}`,
      { available: Object.keys(available).sort() },
    )
    return action
  })
  return CI.workflow(`${program.workflow.id}/${targets.join("+")}`,
    actions.length === 1 ? actions[0]! : () => CI.parallel(actions.map(action => action())))
}

const list = (program: Program, format: OutputFormat): void => {
  const targets = Object.keys(actionTargets(program.actions)).sort()

  if (format === "json") {
    printJson({
      schemaVersion: 1,
      ok: true,
      command: "list",
      workflow: program.workflow.id,
      targets,
      commands: [...(program.requiresTarget ? [] : ["effect-ci run"]), ...targets.map((target) => `effect-ci run ${target}`)],
    })
    return
  }

  console.log(`Workflow: ${program.workflow.id}`)
  console.log("Run commands:")
  if (!program.requiresTarget) console.log(`  effect-ci run  (whole workflow)`)
  for (const target of targets) console.log(`  effect-ci run ${target}`)
}

export const main = async (
  program: Program,
  args: ReadonlyArray<string> = process.argv.slice(2),
  workflowPath: string = resolve(process.cwd(), ".cloudflare/ci/workflow.ts"),
): Promise<ExitCode> => {
  let format: OutputFormat = detectedFormat()
  const logs: StepLog[] = []

  try {
    const invocation = parseInvocation(args, value => { format = value }, projectRoot(workflowPath))
    format = invocation.format

    if (invocation.help) {
      console.log(help(program.workflow.id))
      console.log("")
      list(program, "text")
      return ExitCode.success
    }

    if (invocation.command === "list") {
      if (format === "mermaid" || format === "dot") {
        throw new CliFailure(
          "CI_USAGE_ERROR",
          ExitCode.usage,
          "Graph output is available for plan, not list",
        )
      }
      list(program, format)
      return ExitCode.success
    }

    if (invocation.command === "doctor") {
      const capabilities = await remoteCapabilities(remoteConnection(projectRoot(workflowPath)))
      const result = { schemaVersion: 1, ok: true, command: "doctor", location: "remote", targets: capabilities.targets,
        ...(capabilities.rerun ? { rerun: true } : {}),
        ...(capabilities.targetDiscovery ? { targetDiscovery: capabilities.targetDiscovery } : {}), dispatched: false }
      if (format === "json") printJson(result)
      else console.log(capabilities.targetDiscovery === "project"
        ? "Remote access ready. Selected goals are discovered inside the project workspace. No workflow started."
        : `Remote access ready. Enrolled goals: ${capabilities.targets.join(", ") || "default workflow only"}. No workflow started.`)
      return ExitCode.success
    }

    // A built-in hosted invocation selects from the host's enrolled goals, not
    // an absent/stale local module. Custom remote handlers retain local validation.
    if (invocation.command === "run" && program.requiresTarget) requireAction(invocation.targets)
    const workflow = invocation.location === "remote" && !program.remote
      ? program.workflow : selectedWorkflow(program, invocation.targets)
    const request: Invocation = {
      command: invocation.command,
      format,
      location: invocation.location,
      ...(invocation.target ? { target: invocation.target } : {}),
      ...(invocation.targets.length > 1 ? { targets: invocation.targets } : {}),
      ...(invocation.rerunFrom ? { rerunFrom: invocation.rerunFrom } : {}),
      ...(invocation.verbose ? { verbose: Math.min(invocation.verbose, 2) as 1 | 2 } : {}),
      ...(invocation.force ? { force: true as const } : {}),
      workflow,
    }

    if (invocation.location === "remote") {
      if (invocation.rerunFrom && program.remote)
        throw new CliFailure("CI_REMOTE_TARGET_UNAVAILABLE", ExitCode.providerUnavailable,
          "Explicit compute reruns require negotiated hosted support; a custom remote handler cannot ignore this option.")
      const result = program.remote
        ? await program.remote(request)
        : await builtInRemote(request, projectRoot(workflowPath), workflowPath)

      if (format === "json") {
        printJson({
          schemaVersion: 1,
          ok: true,
          command: invocation.command,
          location: invocation.location,
          ...(invocation.target ? { target: invocation.target } : {}),
          ...(invocation.targets.length > 1 ? { targets: invocation.targets } : {}),
          workflow: workflow.id,
          result,
        })
      }

      return ExitCode.success
    }

    const defaults = defaultLocalOptions(workflowPath)
    // A host's workspace already is the run's machine (as a GitHub job's runner), so the
    // project's `local` export, a runner for developer machines, does not apply there.
    const overrides = process.env.EFFECT_CI_HOST_WORKSPACE === "1" ? {}
      : typeof program.local === "function"
      ? program.local({ root: projectRoot(workflowPath), workflowPath })
      : program.local ?? {}
    const configured: CI.RunConfiguration = { ...defaults, ...overrides }
    const isolate = makeLocalProjectChecks()
    const localWorkflow = { ...workflow, effect: workflow.effect.pipe(
      Effect.provideService(ProjectChecks, isolate.service),
      // Vite+ caches every script; runner workspaces and machines without `vp` use the package manager.
      Effect.provideService(CIInternal.TraceBinary, traceBinary),
      Effect.provideService(CIInternal.VitePlusAvailable, workspace => workspace.kind === "local" && vitePlusAvailable(workspace.cwd)),
      Effect.provideService(MinimumLogLevel, invocation.verbose >= 2 ? "Debug" : invocation.verbose === 1 ? "Info" : "Warn"),
      Effect.provide(stepLogger(log => format === "json" ? logs.push(log) : printStepLog(log))),
    ) }
    const result = await (async () => {
      try {
        return await CI.runPromise(localWorkflow, {
          ...configured,
          mode: invocation.command === "plan" ? "plan" : "execute",
          ...(invocation.force ? { force: true } : {}),
          ...(format === "json" || format === "mermaid" || format === "dot"
            ? { output: "silent" as const }
            : configured.output
            ? { output: configured.output }
            : {}),
        })
      } finally {
        try { await isolate.dispose() } finally { await configured.dispose?.() }
      }
    })()

    if (format === "json") {
      printJson({
        schemaVersion: 1,
        ok: true,
        command: invocation.command,
        location: invocation.location,
        ...(invocation.target ? { target: invocation.target } : {}),
        ...(invocation.targets.length > 1 ? { targets: invocation.targets } : {}),
        workflow: workflow.id,
        plan: result.plan,
        ...(logs.length ? { logs } : {}),
      })
    } else if (format === "mermaid") {
      console.log(formatPlanMermaid(result.plan))
    } else if (format === "dot") {
      console.log(formatPlanDot(result.plan))
    }

    return ExitCode.success
  } catch (error) {
    const failure = classifyFailure(error)

    if (format === "json") {
      printJson({
        schemaVersion: 1,
        ok: false,
        error: {
          code: failure.code,
          message: failure.message,
          ...(failure.details === undefined ? {} : { details: failure.details }),
        },
        ...(logs.length ? { logs } : {}),
      })
    } else {
      console.error(`Error [${failure.code}]: ${failure.message}`)
    }

    return failure.exitCode
  }
}

export const runCli = async (
  args: ReadonlyArray<string> = process.argv.slice(2),
  cwd: string = process.cwd(),
): Promise<void> => {
  // Discovery/help must never run the workflow or initialize a project.
  // Explicit `run` remains the entrypoint for executing the default workflow.
  if (args.length === 0) args = ["--help"]
  let format = detectedFormat()
  try {
    if (args[0] === "--version" || args[0] === "version") {
      // -v names which CLI runs (see local-cli.ts); the version is always this CLI's.
      const flags = args.slice(1).filter(arg => arg !== "--verbose" && !/^-v+$/.test(arg))
      if (flags.includes("--agent")) format = "json"
      const requested = flags.find(arg => arg.startsWith("--format="))?.slice("--format=".length)
      if (requested === "text" || requested === "json") format = requested
      if (flags.some(arg => arg !== "--agent" && arg !== "--format=text" && arg !== "--format=json"))
        throw new CliFailure("CI_USAGE_ERROR", ExitCode.usage, "Use effect-ci --version [--format=text|json]")
      const version = cliVersion()
      if (!version) throw new CliFailure("CI_VERSION_UNKNOWN", ExitCode.workflowFailure, "Cannot find the effect-ci package.json")
      if (format === "json") printJson({ schemaVersion: 1, ok: true, command: "version", version })
      else console.log(version)
      return
    }
    for (const [key, value] of Object.entries(projectEnvironment(cwd))) {
      if (process.env[key] === undefined) process.env[key] = value
    }
    const remaining: string[] = []
    for (let index = 0; index < args.length; index++) {
      const argument = args[index]!
      if (argument !== "--env-file" && !argument.startsWith("--env-file=")) {
        remaining.push(argument)
        continue
      }
      const path = argument === "--env-file" ? args[++index] : argument.slice("--env-file=".length)
      if (!path || path.startsWith("--")) {
        throw new CliFailure("CI_USAGE_ERROR", ExitCode.usage, "--env-file requires a path")
      }
      let settings: ReturnType<typeof parseEnv>
      try { settings = parseEnv(readFileSync(resolve(cwd, path), "utf8")) }
      catch {
        throw new CliFailure("CI_USAGE_ERROR", ExitCode.usage, `Cannot read environment file: ${path}`)
      }
      Object.assign(process.env, settings)
      // The self-hosted service and client can share one configuration file.
      if (settings.EFFECT_CI_REMOTE_URL ?? settings.EFFECT_CI_PUBLIC_URL) {
        process.env.EFFECT_CI_REMOTE_URL = settings.EFFECT_CI_REMOTE_URL ?? settings.EFFECT_CI_PUBLIC_URL
      }
      if (settings.EFFECT_CI_REMOTE_TOKEN ?? settings.EFFECT_CI_API_TOKEN) {
        process.env.EFFECT_CI_REMOTE_TOKEN = settings.EFFECT_CI_REMOTE_TOKEN ?? settings.EFFECT_CI_API_TOKEN
      }
      if (settings.CF_ACCESS_CLIENT_ID && settings.CF_ACCESS_CLIENT_SECRET && !settings.CF_ACCESS_TOKEN) {
        process.env.CF_ACCESS_TOKEN = ""
      }
    }
    args = remaining.length ? remaining : ["--help"]
    if (args[0] === "push") {
      const requested = args.find(arg => arg.startsWith("--format="))?.slice("--format=".length)
      if (requested === "text" || requested === "json") format = requested
      await runPush(args.slice(1), cwd, format === "json" ? "json" : "text")
      return
    }
    if (args[0] === "merge") {
      const requested = args.find(arg => arg.startsWith("--format="))?.slice("--format=".length)
      if (requested === "text" || requested === "json") format = requested
      await runMerge(args.slice(1), cwd, format === "json" ? "json" : "text")
      return
    }
    if (args[0] === "login") {
      await runLogin(args.slice(1))
      return
    }
    if (args[0] === "setup") {
      const { packagedSource, runInfrastructure } = await import("./infrastructure.ts")
      const requested = args.find(arg => arg.startsWith("--format="))?.slice("--format=".length)
      if (requested === "text" || requested === "json") format = requested
      await runInfrastructure(args.slice(1), { source: packagedSource(), format: format === "json" ? "json" : "text" })
      return
    }
    if (args[0] === "oidc") {
      const host = process.env.EFFECT_CI_REMOTE_URL || readUserConfig().remoteUrl
      await runOidc(args.slice(1), cwd, host ? remoteHeaders(host) : new Headers({ "content-type": "application/json" }), host)
      return
    }
    // A configured hosted suite does not need a local workflow to dispatch Git HEAD.
    // Keep explicit paths and discovered programs on the existing custom-runner path.
    const explicit = args.some((arg) => arg === "--workflow" || arg.startsWith("--workflow=") || looksLikeWorkflowPath(arg))
    // Readiness must not import project modules, initialize markers, inspect a
    // dirty tree as execution input, or create a remote workflow.
    if (!explicit) {
      const invocation = parseInvocation(args, value => { format = value }, cwd)
      if (invocation.command === "doctor") {
        process.exitCode = await main({ workflow: CI.workflow("hosted", function* () {}) }, args,
          resolve(cwd, ".cloudflare/ci/workflow.ts"))
        return
      }
    } else if (args[0] === "doctor") {
      throw new CliFailure("CI_USAGE_ERROR", ExitCode.usage, "doctor checks the current project's remote configuration; do not pass a workflow path")
    }
    if (!explicit) {
      const invocation = parseInvocation(args, value => { format = value }, cwd)
      if (!invocation.help && invocation.command === "run" && !invocation.targets.length) {
        const path = findWorkflow(cwd)
        if (!path || (basename(path).startsWith("ci.") && readFileSync(path, "utf8").trim() === "")) {
          requireAction(invocation.targets)
        }
      }
      if (invocation.location === "remote" && invocation.command === "run") {
        process.exitCode = await main({ workflow: CI.workflow("hosted", function* () {}) }, args,
          resolve(cwd, ".cloudflare/ci/workflow.ts"))
        return
      }
    }
    if (!explicit && !findWorkflow(cwd)) {
      const invocation = parseInvocation(args, value => { format = value }, cwd)
      if (invocation.location === "local" && (invocation.help || invocation.command !== "run")) {
        let program: Program
        try { program = inferJavaScriptProgram(resolve(cwd)) }
        catch (error) {
          if (invocation.help && error instanceof CliFailure &&
              ["CI_ZERO_CONFIG_UNSUPPORTED", "CI_ZERO_CONFIG_NO_TASKS"].includes(error.code)) {
            console.log(help("no workflow selected"))
            process.exitCode = ExitCode.success
            return
          }
          throw error
        }
        process.exitCode = await main(program, args, resolve(cwd, ".cloudflare/ci/ci.ts"))
        return
      }
    }
    initializeJavaScriptProject(args, cwd)
    const loaded = await loadProgram(args, cwd)
    process.exitCode = await main(loaded.program, loaded.args, loaded.path)
  } catch (error) {
    const failure = classifyFailure(error)
    if (format === "json") {
      printJson({ schemaVersion: 1, ok: false, error: {
        code: failure.code, message: failure.message,
        ...(failure.details === undefined ? {} : { details: failure.details }),
      } })
    } else console.error(`Error [${failure.code}]: ${failure.message}`)
    process.exitCode = failure.exitCode
  }
}
