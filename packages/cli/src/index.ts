import { homedir } from "node:os"
import { hasWorkloadIdentity, workloadHeaders } from "./workload-auth.ts"
import { runOidc } from "./oidc.ts"
import { followRun, hostSteps, localRuns, localTimeline, neededBy, runJson, stepNamed, type EndedRun, type RunRecord } from "./run-record.ts"
import { machineProfile, nodeIn } from "./machine-profile.ts"
import { renderWaterfall, whyLines, whyText } from "./waterfall.ts"
import { clonedDefaultBranch, gitFetch, gitPush, projectRemote, pushUntilFound, hasGitRemote, hostGitEnvironment, hostRemote, linkProject, remoteHead, useHostRemote, type HostRemote, type PushResult } from "./push.ts"
import type { RunEvent, Timeline } from "./profile.ts"
import type { PushedChecks, PushTimes } from "./push-times.ts"
import { vitePlusAvailable, vitePlusTasks } from "./vite-plus.ts"
import { cacheRoot, traceBinary, tracedEnvironment } from "@effect-ci/ci/trace"
import { environmentCheckCache, hostTrustedCheckCache } from "./check-evidence.ts"
import { existsSync, lstatSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { execFileSync } from "node:child_process"
import { basename, dirname, join, resolve, sep } from "node:path"
import { pathToFileURL } from "node:url"
import { parseArgs, parseEnv } from "node:util"
import { projectEnvironment } from "./project-env.ts"
import { determineAgent } from "@vercel/detect-agent"
import * as CI from "@effect-ci/ci"
import * as CIInternal from "@effect-ci/ci/internal"
import { nodeRequest, nodeSatisfies } from "@effect-ci/ci/project-node"
import { nodeFolders } from "@effect-ci/ci/project-node-install"
import * as Cause from "effect/Cause"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Result from "effect/Result"
import * as Fiber from "effect/Fiber"
import type { Logger } from "effect/Logger"
import { CurrentLogAnnotations, CurrentLoggers, MinimumLogLevel } from "effect/References"
import { ProjectChecks } from "@effect-ci/cloudflare-dynamic-worker/project-service"
import { LocalIsolateUnavailable, makeLocalProjectChecks } from "@effect-ci/cloudflare-dynamic-worker/local"
import { startApprovalLinks, type LocalApprovalLinks } from "./approval-links.ts"
import { answerPushApproval, sendDecision, approvalEnvironmentNames, approvalId, environmentApprovalHandler, hostedApprovals, terminalApprovalPrompt } from "./approvals.ts"
import { broughtStep, keepPassedSteps, keepReturned, passedSteps, rollbacksOf } from "./passed-steps.ts"
import { cachedAccessToken, readRemoteProfile } from "./remote-auth.ts"
import { runLogin } from "./login.ts"
import { hostRepoName, projectHost } from "./project-host.ts"
import { readProjectRemote, resolveRemote } from "./remote-config.ts"
import { githubSourceComparison } from "./source-comparison.ts"
import { cliVersion } from "./version.ts"
import { FeedbackUsage, feedbackHint } from "./feedback.ts"
import { followWorkflowCode } from "./sdk-loader.ts"
import { reportCode } from "./workflow-code.ts"
import { changedVariables } from "./changed-variables.ts"
import { handedValues } from "./handed-values.ts"
import { stepsAhead } from "./steps-ahead.ts"
import { eachOnce, formatPlans, plannedEvents, runsFor, type EventPlan } from "./plan-events.ts"

export type OutputFormat = "json" | "mermaid" | "dot" | "text"

export interface Program {
  readonly requiresTarget?: boolean
  /** Without a ci.ts, the scripts a push runs: what a host's `--step` was planned among. */
  readonly usual?: ReadonlyArray<string>
  /** What `ci run <target>` can select: exported steps and workflows. */
  readonly steps?: Readonly<Record<string, unknown>>
  readonly local?: CI.RunConfiguration | ((context: LocalContext) => CI.RunConfiguration)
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
  /** On a host: the step asked for failed itself. What it needs passed, so an optional one may fail like this. */
  ownFailure: CIInternal.checkExit.own,
  /** On a host: a step the workflow asks for before this one failed (`--needs`). */
  neededFailure: CIInternal.checkExit.needed,
  /** On a host: what the step needs failed, not the step. The codes above and this one say that it failed as code can
   * go on from: a crash (a plain `throw`) stays 1, as whatever else ends the process. */
  prerequisiteFailure: CIInternal.checkExit.prerequisite,
} as const

type ExitCode = typeof ExitCode[keyof typeof ExitCode]

class CliFailure extends Error {
  readonly code: string
  readonly exitCode: ExitCode
  readonly details?: unknown
  /** What the command got to, beside its error: `runJson` of a push's run. */
  readonly result?: Readonly<Record<string, unknown>> | undefined

  constructor(
    code: string,
    exitCode: ExitCode,
    message: string,
    details?: unknown,
    result?: Readonly<Record<string, unknown>>,
  ) {
    super(message)
    this.result = result
    this.code = code
    this.exitCode = exitCode
    this.details = details
  }
}

type Target = Effect.Effect<unknown, unknown, any> | CI.Workflow<unknown>

/** Exported steps and workflows, each runnable by its export name. */
const runTargets = (steps: Program["steps"]): Readonly<Record<string, Target>> =>
  Object.fromEntries(
    Object.entries(steps ?? {}).flatMap(([name, value]): Array<[string, Target]> =>
      CIInternal.isStep(value) || (name !== "default" && CIInternal.isWorkflow(value)) ? [[name, value]] :
        CIInternal.pipedStep(value) ? [[name, value as Target]] : []),
  )

const agentEnvironment = await determineAgent().catch(() => ({ isAgent: false }))

const detectedFormat = (): OutputFormat => {
  try {
    return agentEnvironment.isAgent ? "json" : "text"
  } catch {
    return "text"
  }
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

const remoteConnection = (root: string) => {
  const configuredRepository = gitOptional(root, "config", "--get", "remote.origin.url")
  const profile = configuredRepository ? readRemoteProfile(cloneUrl(configuredRepository)) : undefined
  const configured = resolveRemote(process.env, profile, readProjectRemote(root), projectHost(root))
  const remoteUrl = configured.url

  if (!remoteUrl) {
    throw new CliFailure(
      "CI_REMOTE_UNAVAILABLE",
      ExitCode.providerUnavailable,
      "This project has no Effect CI host. Run ci setup, or ci login <host> for one that exists.",
    )
  }

  if (hasWorkloadIdentity()) {
    const service = new URL(remoteUrl)
    if (!["/", "/api"].includes(service.pathname)) throw new CliFailure("CI_REMOTE_AUTH_REQUIRED", ExitCode.providerUnavailable,
      "Workload authentication requires the hosted service origin, without a demo route prefix")
    return { remoteUrl: service.origin + "/api", headers: new Headers(), accessOnly: false, workload: true,
      requestHeaders: () => workloadHeaders(service.origin) }
  }
  const headers = remoteHeaders(remoteUrl, configured.token)
  // An Access session or an Access service token (agents, a GitHub Actions job) without an API token.
  const accessOnly = !configured.token && (headers.has("cf-access-token") || headers.has("cf-access-client-id"))
  if (accessOnly) headers.delete("authorization")
  if (process.env.GITHUB_ACTIONS === "true" && !configured.token && !accessOnly)
    throw new CliFailure("CI_REMOTE_AUTH_REQUIRED", ExitCode.providerUnavailable,
      "GitHub Actions remote authentication requires permissions: id-token: write, or the host's Access service token (CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET)")
  if (!configured.token && !accessOnly) {
    throw new CliFailure(
      "CI_REMOTE_AUTH_REQUIRED",
      ExitCode.providerUnavailable,
      `Remote endpoint found, but authentication is missing. For an enrolled Access identity, run ci login ${new URL(remoteUrl).origin}, then ci doctor. Other hosts require your private Effect CI API profile. Keep credentials out of project env files; never use a deployment token.`,
    )
  }

  return { remoteUrl, headers, accessOnly, workload: false, requestHeaders: async () => headers }
}

const checkHostAccess = async ({ remoteUrl, accessOnly, workload, requestHeaders }: ReturnType<typeof remoteConnection>) => {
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
        workload ? `Workload authentication was rejected. Grant id-token: write, or use the host's Access service token (CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET).`
          : `Remote authentication needs refreshing. Run ci login ${new URL(remoteUrl).origin}, then ci doctor. Other hosts may require their private API profile.`)
    }
    if (response.ok) available = await response.json()
  } catch (error) {
    if (error instanceof CliFailure) throw error
  }
  const descriptor = available as { protocol?: unknown; authentication?: unknown } | undefined
  if (descriptor?.protocol !== "effect-ci-remote-v1")
    throw new CliFailure("CI_REMOTE_TARGET_UNAVAILABLE", ExitCode.providerUnavailable,
      "The remote host did not return compatible capabilities. Check the endpoint and Access login, or update the host.")
  if (accessOnly && (!Array.isArray(descriptor.authentication) ||
    !descriptor.authentication.includes("cloudflare-access-identity")))
    throw new CliFailure("CI_REMOTE_AUTH_REQUIRED", ExitCode.providerUnavailable,
      "This host has not enrolled Access-only remote authentication. Configure its private API profile.")
  if (workload && (!Array.isArray(descriptor.authentication) || !descriptor.authentication.includes("github-oidc")))
    throw new CliFailure("CI_REMOTE_AUTH_REQUIRED", ExitCode.providerUnavailable, "This host has not enabled workload identity authentication")
}

/** The host's Git remote for this project, set up on first use: `cloudflare` by default. */
const pushTarget = (root: string, name: string, connection: ReturnType<typeof remoteConnection>, log: (line: string) => void) => {
  const origin = new URL(connection.remoteUrl).origin
  const existing = hostRemote(root, name, origin)
  if (existing) return existing
  if (hasGitRemote(root, name))
    throw new CliFailure("CI_REMOTE_UNAVAILABLE", ExitCode.providerUnavailable, `Git remote "${name}" is not this host's Git URL (${origin}/git/<repo>.git)`)
  const target = useHostRemote(root, name, origin, hostRepoName(root))
  log(`Added Git remote ${name} → ${target.remote}`)
  return target
}

const budgetsFile = ".agents/budgets.json"

/** The host's Git remote: `origin` when it already points at the host, else `cloudflare`. */
const hostRemoteName = (root: string, connection: ReturnType<typeof hostConnection>) =>
  hostRemote(root, "origin", new URL(connection.remoteUrl).origin) ? "origin" : "cloudflare"

const hostConnection = (cwd: string) => {
  const remote = remoteConnection(cwd)
  return { ...remote, remoteUrl: remote.remoteUrl.replace(/\/+$/, "") + "/" }
}

/** A push's runs as they ended, by the host's own clock. A host older than this CLI says only CI's time. */
const pushedRun = async ({ lines, checks }: PushResult, ok: boolean, tookMs: number, superseded = false): Promise<EndedRun> => {
  const urls = lines.flatMap(line => line.match(/https?:\/\/\S+\/runs\/[^\s/)]+/g) ?? []), said = lines.map(line => /^CI ([\d.]+) s\b/.exec(line)?.[1]).find(Boolean)
  // Without a word of CI, all of it was the push.
  const totalMs = checks ? checks.ended - checks.stored : Math.round(Number(said ?? 0) * 1000), pushMs = Math.max(0, tookMs - totalMs)
  const followed = checks?.ran.runs ?? await runsIn(lines), id = followed[0] ?? checks?.earlier ?? (await runsIn(lines))[0], url = urls.find(url => id && url.endsWith(`/${id}`))
  // Why the host took an earlier pass, where it isn't that nothing they read changed.
  const already = lines.map(line => /^✓ .*?: (already passed .+?)(?: \(|: https?:|$)/.exec(line)?.[1]).find(Boolean)
  return { ...(id ? { id } : {}), ok, totalMs, steps: checks ? hostSteps(checks.ran.steps, checks.stored, checks.ended) : [], calls: [],
    host: { ...(url ? { url } : {}), pushMs, ...(checks?.ran.containers ? { containers: checks.ran.containers } : {}), ...(superseded ? { superseded } : {}), ...(checks ? {} : { unsaid: true }), ...(ok && checks && !followed.length ? { earlier: true, ...(checks.commit ? { commit: checks.commit, why: "only the commit id changed" } : already ? { why: already } : {}) } : {}) } }
}

/** Push through the host and report what it said. A push to the default branch
 * succeeds only when the host moved it, after the commit passed. A branch push
 * fails when its run failed (the branch itself moved). */
const pushThroughHost = async (options: {
  readonly root: string
  readonly target: HostRemote
  readonly env: NodeJS.ProcessEnv
  readonly format: OutputFormat
  readonly connection: ReturnType<typeof hostConnection>
  readonly command: "push" | "merge"
  readonly refspecs: ReadonlyArray<string>
  readonly revision: string
  readonly branch: string
  /** A branch pushed alongside: its own run streams too, but never decides this command's result. */
  readonly alongside?: string
}) => {
  const { root, target, env, format, connection, refspecs } = options
  const began = Date.now()
  const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY)
  // The run's approvals: asked here while Git keeps following the run.
  const result = await pushUntilFound(() => gitPush(root, target, refspecs, env, format === "text", (approval, signal, waited, typed) => answerPushApproval(approval, {
    format: format === "json" ? "json" : "text", interactive,
    origin: new URL(connection.remoteUrl).origin, headers: connection.requestHeaders, signal, waited, typed,
    // The result of a job in GitHub Actions is the run's, so that push follows it to the end.
  }), interactive || process.env.GITHUB_ACTIONS === "true"))
  await reportPush(options, result, began)
}

/** The host's words for how a run it followed ended. */
const verdictOf = ({ lines }: PushResult) => lines.filter(line => /^(?:[✓✗] .*: checks (?:passed|failed)|↷ .*: (?:replaced|superseded) by )/.test(line)).at(-1)

/** What a push says once its runs ended, or wait for a person: its result, for a reader and as JSON. */
const reportPush = async (options: Pick<Parameters<typeof pushThroughHost>[0], "root" | "format" | "connection" | "revision" | "branch" | "alongside"> & { readonly command: "push" | "merge" | "approve" | "reject" },
  result: PushResult, began: number, answer?: object) => {
  const { root, format, connection, command, revision, branch, alongside } = options
  // Also of a push that failed.
  await rememberPush(root, revision, result)
  const failed = result.lines.find(line => line.startsWith("✗") && !(alongside && line.startsWith(`✗ ${alongside} `)))
  // Below it, the first error of each failed check.
  const after = failed ? result.lines.slice(result.lines.indexOf(failed) + 1) : [], end = after.findIndex(line => !line.startsWith("  "))
  const errors = end < 0 ? after : after.slice(0, end)
  const superseded = failed ? undefined : result.lines.find(line => /^↷ \S+ [0-9a-f]{7}: superseded by [0-9a-f]+$/.test(line) && !(alongside && line.startsWith(`↷ ${alongside} `)))
  const ok = result.status === 0 && !failed && !superseded, run = await pushedRun(result, ok, Date.now() - began, superseded !== undefined)
  // One that never reached a run is only Git's answer.
  // An answer's push only follows a run that others started: their waterfall isn't its own.
  if (format === "text" && run.id && !answer) console.log(`\n${renderWaterfall(run, { colour: inColour(), columns: process.stdout.columns, hereNode: run.steps.some(step => step.machine) ? await nodeIn(root) : undefined })}`)
  const last = result.checks?.last
  /** How the run ended, in the host's words: none while it waits for another answer. */
  const verdict = answer && verdictOf(result)
  const facts = { command, branch, revision, ...answer, ...(verdict ? { verdict } : {}), ...runJson(run), ...(result.checks?.notes ? { notes: result.checks.notes } : {}), ...(last ? { last } : {}) }, more = run.id ? { more: `ci profile ${run.id} --format=json` } : {}
  const approvals = result.approvals.length ? { approvals: result.approvals } : {}
  // This commit has no verdict of its own: not a pass, though nothing failed.
  if (superseded && result.status === 0)
    throw new CliFailure("CI_SUPERSEDED", ExitCode.workflowFailure, superseded, { lines: result.lines, ...approvals }, { ...facts, ...more })
  if (result.status !== 0 || failed) {
    const message = failed ? [failed, ...errors].join("\n") : (result.lines.length ? `git push was refused: ${result.lines.at(-1)}` : "git push failed")
    throw new CliFailure(result.lines.length ? "CI_WORKFLOW_FAILED" : "CI_REMOTE_FAILED",
      result.lines.length ? ExitCode.workflowFailure : ExitCode.providerUnavailable, message, { lines: result.lines, ...approvals }, { ...facts, ...more })
  }
  // An answer's exit code is the run's: without a result, it is not a pass.
  if (answer && !verdict)
    throw new CliFailure("CI_RUN_UNFINISHED", ExitCode.workflowFailure, `${revision.slice(0, 7)} on ${branch} ${result.approvals.length ? `waits for another answer: ${result.approvals.map(({ title }) => title).join(", ")}`
      : "hasn't ended yet, so whether it passes isn't known. The same command follows it again"}`, { lines: result.lines, ...approvals }, { ...facts, ...more })
  const overBudget = await budgetsAfterPush(root, connection, result.lines)
  if (format === "text") for (const failure of overBudget ?? []) console.error(`effect-ci: ✗ budget: ${failure}`)
  if (format === "json") console.log(JSON.stringify({ schemaVersion: 2, ok: true, ...facts, ...approvals, ...(overBudget?.length ? { overBudget } : {}), ...more }))
  // Its reader may see no other lines than these (`ci push | tail`).
  else if (last) console.log(last.join("\n"))
}

/** A GitHub Actions run for a pull request checks out GitHub's merge commit, detached. It is pushed as
 * gh/pr-<number>, a branch GitHub owns: each update makes a new merge commit, so it replaces the host's copy.
 * Only the number is read. The pull request's branch name is its author's choice and never reaches Git.
 * Any other event (a push to main included) pushes the checked-out branch, never replaced. */
export const actionsPullRequest = (env: NodeJS.ProcessEnv, read = (path: string) => readFileSync(path, "utf8")): { readonly branch: string } | undefined => {
  if (env.GITHUB_ACTIONS !== "true" || env.GITHUB_EVENT_NAME !== "pull_request") return undefined
  let number: unknown
  try { number = (JSON.parse(read(env.GITHUB_EVENT_PATH ?? "")) as { pull_request?: { number?: unknown } }).pull_request?.number } catch {}
  if (typeof number !== "number" || !Number.isSafeInteger(number) || number < 1)
    throw new CliFailure("CI_USAGE_ERROR", ExitCode.usage, "GitHub Actions said pull_request, but its event file has no pull request number")
  return { branch: `gh/pr-${number}` }
}

/** `ci push [--to <git remote>]`: `git push` to the host, which runs the commit's CI and streams it back. */
const runPush = async (input: ReadonlyArray<string>, cwd: string, detected: OutputFormat): Promise<void> => {
  const requested = input.find(arg => arg.startsWith("--format="))?.slice("--format=".length)
  if (requested !== undefined && requested !== "text" && requested !== "json")
    throw new CliFailure("CI_USAGE_ERROR", ExitCode.usage, "ci push supports --format=text or --format=json")
  const format: OutputFormat = requested ?? detected
  const force = input.includes("--force") || input.includes("-f")
  const args = input.filter(arg => !arg.startsWith("--format=") && arg !== "--force" && arg !== "-f")
  if (args.includes("--help") || args.includes("-h")) return console.log(`Usage: ci [--env-file <path>] push [--to <git remote>] [--force] [--format=text|json]

Push HEAD to your host and follow its CI run, which runs the commit in the host's
container with the same commands as ci run. On the default branch, the
branch moves only once the commit passed. --to names the Git remote (default:
origin when it points at the host, else cloudflare, added on first use). --force
replaces the host's branch even when it isn't an ancestor of HEAD (a rebased or
amended branch, or a mirror of one). --env-file loads host settings from a file.

In GitHub Actions, a pull_request run pushes as gh/pr-<number> and replaces it;
other events push the checked-out branch.`)
  const to = args[0] === "--to" ? args[1] : undefined
  if (args.length > (to ? 2 : 0)) throw new CliFailure("CI_USAGE_ERROR", ExitCode.usage, "Use ci push [--to <git remote>] [--force]")
  const root = gitOptional(cwd, "rev-parse", "--show-toplevel")
  if (!root) throw new CliFailure("CI_USAGE_ERROR", ExitCode.usage, "ci push runs inside a Git repository")
  const pullRequest = actionsPullRequest(process.env)
  const branch = pullRequest?.branch ?? gitOptional(root, "symbolic-ref", "--quiet", "--short", "HEAD")
  if (!branch) throw new CliFailure("CI_USAGE_ERROR", ExitCode.usage, "Check out a branch before pushing")
  const connection = hostConnection(cwd)
  const target = pushTarget(root, to ?? hostRemoteName(root, connection), connection, line => { if (format === "text") console.log(line) })
  const env = hostGitEnvironment(new URL(connection.remoteUrl).origin)
  await pushThroughHost({ root, target, env, format, connection, command: "push", refspecs: [`${force || pullRequest ? "+" : ""}HEAD:refs/heads/${branch}`],
    revision: git(root, "rev-parse", "HEAD"), branch })
}

/** A host run's events: its Workflow steps' own timings, never this machine's clock. */
const runEvents = async (connection: ReturnType<typeof hostConnection>, id: string, signal?: AbortSignal) => {
  const response = await fetch(`${new URL(connection.remoteUrl).origin}/runs/${encodeURIComponent(id)}/events`,
    { headers: await connection.requestHeaders(), ...(signal ? { signal } : {}) })
  if (!response.ok) throw new CliFailure("CI_REMOTE_FAILED", ExitCode.providerUnavailable, `Run ${id}: the host answered ${response.status}`)
  return (await import("./profile.ts")).parseEvents(await response.text())
}

/** The project's time budgets, when it has any. */
const projectBudgets = async (path: string) => {
  if (!existsSync(path)) return undefined
  try { return (await import("./budgets.ts")).parseBudgets(readFileSync(path, "utf8")) }
  catch (error) { throw new CliFailure("CI_USAGE_ERROR", ExitCode.usage, `${path}: ${error instanceof Error ? error.message : String(error)}`) }
}

/** The runs a push followed, as the host named them in its output. */
const runsIn = async (lines: ReadonlyArray<string>) => {
  const { runIdOf } = await import("./profile.ts")
  return [...new Set(lines.flatMap(line => line.match(/https?:\/\/\S+\/runs\/[^\s/)]+/g) ?? []).map(runIdOf))]
}

/** The last `ci push` of this checkout: the runs it followed, and CI's time by the host's clock. */
interface LastPush { readonly revision: string; readonly at: number; readonly runs: ReadonlyArray<string>; readonly ciSeconds?: number; readonly times?: PushTimes; readonly checks?: PushedChecks }
const lastPushFile = (root: string) => resolve(root, git(root, "rev-parse", "--git-path", "effect-ci-last-push.json"))
const rememberPush = async (root: string, revision: string, { lines, times, checks }: PushResult) => {
  try {
    const ci = lines.map(line => /^CI ([\d.]+) s\b/.exec(line)?.[1]).find(Boolean)
    // An earlier run that answered the push isn't where this push's time went.
    const runs = await runsIn(lines.filter(line => !line.startsWith("✓")))
    writeFileSync(lastPushFile(root), JSON.stringify({ revision, at: Date.now(), runs, ...(ci ? { ciSeconds: Number(ci) } : {}), ...(times ? { times } : {}), ...(checks ? { checks } : {}) } satisfies LastPush))
  } catch { /* Only `ci profile` reads it. */ }
}

/** Undefined before the first `ci push` here. */
const lastPush = (root: string): LastPush | undefined => { try { return JSON.parse(readFileSync(lastPushFile(root), "utf8")) as LastPush } catch { return undefined } }

/** The newest push Git itself recorded here, `ci push` or `git push`: the commit a remote branch moved to. */
const pushedByGit = (root: string): { readonly revision: string; readonly at: number } | undefined => {
  const refs = gitOptional(root, "for-each-ref", "--format=%(refname)", "refs/remotes")?.split("\n").filter(Boolean) ?? []
  const pushes = refs.flatMap(ref => {
    const [, revision, at] = /^([0-9a-f]{40}) .*@\{(\d+)\} update by push$/.exec(gitOptional(root, "log", "-g", "-1", "--date=unix", "--format=%H %gd %gs", ref, "--") ?? "") ?? []
    return revision ? [{ revision, at: Number(at) * 1000 }] : []
  })
  return pushes.sort((a, b) => b.at - a.at)[0]
}

/** The events of a commit's own runs: its push's, the merge queue's, and the branch's it landed on. */
const commitRuns = async (connection: ReturnType<typeof hostConnection>, root: string, revision: string) => {
  const { artifactsRunId, landedRunId, queueRunId } = await import("@effect-ci/app/run-ids")
  const repo = hostRemote(root, hostRemoteName(root, connection), new URL(connection.remoteUrl).origin)?.repo ?? projectRemote(root, new URL(connection.remoteUrl).origin).repo
  const branches = new Set(["main", clonedDefaultBranch(root), gitOptional(root, "symbolic-ref", "--quiet", "--short", "HEAD")])
  const ids = [artifactsRunId(repo, revision), ...[...branches].flatMap(branch => branch ? [queueRunId(repo, branch, revision), landedRunId(repo, branch, revision)] : [])]
  return (await Promise.all(ids.map(async id => ({ id, events: await runEvents(connection, id, AbortSignal.timeout(10_000)).catch(() => []) })))).filter(run => run.events.length)
}

/** `ci ssh <check> [-- <command>]`. Its exit code is the command's. */
const runSsh = async (input: ReadonlyArray<string>, cwd: string, chosen: (format: OutputFormat) => void): Promise<void> => {
  const { ssh, sshHelp } = await import("./ssh.ts"), usage = "Use ci ssh <check> [--yes] [-- <command>]", split = input.indexOf("--")
  const [own, command] = split < 0 ? [input, []] : [input.slice(0, split), input.slice(split + 1)]
  const { values, positionals } = (() => {
    try { return parseArgs({ args: [...own], options: { format: { type: "string" }, yes: { type: "boolean" }, to: { type: "string" }, help: { type: "boolean", short: "h" } }, allowPositionals: true }) }
    catch (error) { throw new CliFailure("CI_USAGE_ERROR", ExitCode.usage, `${error instanceof Error ? error.message : error}. ${usage}`) }
  })()
  if (values.help) return console.log(sshHelp)
  if (values.format === "text" || values.format === "json") chosen(values.format)
  const [check] = positionals
  if (!check || positionals.length > 1 || split >= 0 && !command.length || values.format !== undefined && values.format !== "text" && values.format !== "json") throw new CliFailure("CI_USAGE_ERROR", ExitCode.usage, usage)
  const root = gitOptional(cwd, "rev-parse", "--show-toplevel")
  if (!root) throw new CliFailure("CI_USAGE_ERROR", ExitCode.usage, "ci ssh runs inside a Git repository")
  const connection = hostConnection(cwd), { origin } = new URL(connection.remoteUrl), name = values.to ?? hostRemoteName(root, connection), target = hostRemote(root, name, origin)
  if (!target) throw new CliFailure("CI_REMOTE_UNAVAILABLE", ExitCode.providerUnavailable, `This checkout was never pushed to ${origin}: ci push first`)
  // A command's output is its own, also for an agent: JSON only when asked for.
  const capture = values.format === "json" && command.length > 0
  const result = await Effect.runPromise(ssh({ origin, headers: connection.requestHeaders, repo: target.repo, branch: gitOptional(root, "symbolic-ref", "--quiet", "--short", "HEAD") ?? clonedDefaultBranch(root) ?? "main",
    commits: git(root, "rev-list", "--first-parent", "--max-count=50", "HEAD").split("\n") }, { check, command, yes: values.yes === true, capture }).pipe(Effect.result))
  if (Result.isFailure(result)) {
    const { message, usage, refused } = result.failure
    throw new CliFailure(usage ? "CI_USAGE_ERROR" : refused ? "CI_SSH_REFUSED" : "CI_REMOTE_FAILED", usage || refused ? ExitCode.usage : ExitCode.providerUnavailable, message)
  }
  const { exitCode, passed } = result.success
  if (capture || passed && values.format === "json") console.log(JSON.stringify({ ok: exitCode === 0, command: "ssh", ...result.success }))
  else if (passed) console.error(`${check} passed this time, nothing to open`)
  process.exitCode = exitCode
}

const inColour = () => !!process.stdout.isTTY && process.env.NO_COLOR === undefined && process.env.FORCE_COLOR !== "0"

/** What `ci profile [<run or commit>]` shows: that run, that commit's runs, or this checkout's last push. */
const profiledRuns = async (connection: ReturnType<typeof hostConnection>, cwd: string, asked: string | undefined, own = false) => {
  const { runIdOf } = await import("./profile.ts")
  const root = gitOptional(cwd, "rev-parse", "--show-toplevel")
  const commit = asked === undefined || asked.includes("/runs/") || !root ? undefined : gitOptional(root, "rev-parse", "--verify", "--quiet", "--end-of-options", `${asked}^{commit}`)
  if (asked !== undefined && !commit) return { runs: [{ id: runIdOf(asked), events: await runEvents(connection, runIdOf(asked)) }] }
  if (!root) throw new CliFailure("CI_USAGE_ERROR", ExitCode.usage, "Not in a Git repository: use ci profile <run>")
  if (commit) return { revision: commit, runs: await commitRuns(connection, root, commit) }
  const last = lastPush(root), byGit = pushedByGit(root)
  // A plain `git push` after it is the last one. Git writes its own down in whole seconds, before `ci push` ends.
  if (last && (own || !(byGit && byGit.at > last.at)))
    return { revision: last.revision, ciSeconds: last.ciSeconds, times: last.times, runs: await Promise.all(last.runs.map(async id => ({ id, events: await runEvents(connection, id) }))) }
  const revision = byGit?.revision ?? git(root, "rev-parse", "HEAD")
  return { revision, runs: await commitRuns(connection, root, revision) }
}

/** The local run `ci profile` is about: the one named, or the last one when no push from here came after it. */
const localRun = (root: string, asked: string | undefined): RunRecord | undefined => {
  const runs = localRuns(cacheRoot(root))
  if (asked !== undefined) return runs.find(run => run.id === asked)
  const pushed = existsSync(join(root, ".git")) && lastPush(root)?.at || 0
  return runs[0] && runs[0].at > Math.max(pushed, (existsSync(join(root, ".git")) && pushedByGit(root)?.at) || 0) ? runs[0] : undefined
}

/** `run`: here. Without one it is in a push's run, or in the run `asked`. */
interface StepAt { readonly id: string; readonly run?: RunRecord; readonly asked?: string }

/** The last run or `ci push` from here that had this step. */
const stepHere = (name: string, records: ReadonlyArray<RunRecord>, last: LastPush | undefined): StepAt | undefined => {
  const run = records.find(run => { const step = stepNamed(run, name); return step && step.status !== "skipped" })
  const ids = [name, ...records.flatMap(({ names }) => names && Object.hasOwn(names, name) ? [names[name]!] : [])]
  const pushed = last?.checks?.ran.steps.find(step => ids.includes(step.id) && step.status !== "skipped")
  return pushed && last!.at > (run?.at ?? 0) ? { id: pushed.id } : run ? { id: stepNamed(run, name)!.id, run } : undefined
}

/** A second name that isn't a run is a step of the first. */
const stepOfRun = async (asked: string, name: string, records: ReadonlyArray<RunRecord>): Promise<StepAt | undefined> => {
  const run = records.find(({ id }) => id === asked), step = run && stepNamed(run, name)
  return step ? { id: step.id, run } : run || looksLikeRun(name) ? undefined : { id: name, asked }
}

/** A host's ids end in a hash; a local one starts with `r-`. */
const looksLikeRun = (name: string) => name.includes("/runs/") || /^r-[0-9a-f]{8}$/.test(name) || /[-_][0-9a-f]{8,}(-\d+)?$/.test(name)
const namesRun = async (name: string, root: string | undefined) => looksLikeRun(name) || !!root && gitOptional(root, "rev-parse", "--verify", "--quiet", "--end-of-options", `${name}^{commit}`) !== undefined

/** A host's runs as `ci run` keeps its own: each check with its calls, from their events. */
const hostRun = async (found: ReadonlyArray<{ readonly id: string; readonly events: ReadonlyArray<RunEvent> }>, timeline: Timeline, times: PushTimes | undefined, origin: string): Promise<EndedRun> => {
  const { RunSteps } = await import("@effect-ci/app/run-steps"), seen = new RunSteps()
  for (const { id, events } of found) for (const event of events) seen.saw(id, event)
  const { steps, containers } = seen.take(), at = found.flatMap(({ events }) => events.map(({ timestamp }) => timestamp)), id = found[0]?.id
  return { ...(id ? { id } : {}), ok: !found.some(({ events }) => events.some(({ type }) => /^workflow_(errored|terminated)$/.test(type))), totalMs: timeline.totalMs,
    steps: hostSteps(steps, times?.stored ?? (at.length ? Math.min(...at) : 0), at.length ? Math.max(...at) : undefined),
    calls: [...timeline.push?.rows ?? [], ...timeline.rows].filter(row => !row.uncovered).map(({ lane, runId, name, where, startMs, endMs, script }) => ({ ...(runId === "push" || lane === "run" ? {} : { step: lane }), name, where, startMs, endMs, ...(script ? { script } : {}) })),
    host: { ...(id ? { url: `${origin}/runs/${id}` } : { earlier: true }), ...(timeline.push && !timeline.push.hostOnly ? { pushMs: timeline.push.totalMs } : {}), ...(containers ? { containers } : {}) } }
}

/** After a push: the runs it followed against the project's budgets. Said, never fatal: the commit
 * already landed, and one run's times are noisy. `ci profile <runs> --budgets` is the check that fails. */
const budgetsAfterPush = async (root: string, connection: ReturnType<typeof hostConnection>, lines: ReadonlyArray<string>) => {
  try {
    const budgets = await projectBudgets(join(root, budgetsFile))
    if (!budgets) return undefined
    const { checkBudgets, phasesOf } = await import("./budgets.ts")
    const ids = await runsIn(lines)
    const failures: string[] = []
    for (const id of ids) {
      // A run still going (its event stream stays open), or one the host can't read: not judged.
      const events = await runEvents(connection, id, AbortSignal.timeout(10_000)).catch(() => undefined)
      if (events) failures.push(...checkBudgets(budgets, [phasesOf(id, events)]).failures.map(failure => failure.includes(id) ? failure : `${failure} (${id})`))
    }
    return failures
  } catch { return undefined }
}

/** `ci profile <run> [<after run>]`: where a host run's wall clock went, per phase; two runs compare before → after.
 * `--budgets` checks the runs' median phase times against `.agents/budgets.json` instead, and fails over them. */
const runProfile = async (input: ReadonlyArray<string>, cwd: string, detected: OutputFormat): Promise<void> => {
  const requested = input.find(arg => arg.startsWith("--format="))?.slice("--format=".length)
  if (requested !== undefined && requested !== "text" && requested !== "json" && requested !== "otlp")
    throw new CliFailure("CI_USAGE_ERROR", ExitCode.usage, "ci profile supports --format=text, --format=json or --format=otlp")
  const otlp = requested === "otlp", format: OutputFormat = otlp ? "json" : requested ?? detected
  const runs = input.filter(arg => !arg.startsWith("-"))
  if (input.includes("--help") || input.includes("-h")) return console.log(`Usage: ci [--env-file <path>] profile [<step, run or commit>] [--format=text|json|otlp]
       ci [--env-file <path>] profile <run> <step> [--format=text|json|otlp]
       ci [--env-file <path>] profile <run> <after run> [--format=text|json]
       ci [--env-file <path>] profile <run>... --budgets[=<file>] [--format=text|json]

Show where CI's time went: every call with its start and its time, and the time
none of them covers. Without a run, that is the last ci run or push from this
checkout, whichever was later. It never runs anything. A step has the name ci run
gives it: the last run that had it, with only its calls and those of the steps it needed.
A run is its id or its URL; a commit is anything Git can name. With two runs,
compare their phases before → after.
--format=otlp prints the run as an OpenTelemetry trace, for any viewer that opens
OTLP JSON: ci profile --format=otlp > trace.json
--budgets fails when the runs' median time in a phase is over its budget in
.agents/budgets.json. Give three runs, so one slow Container fails nothing.
A Container start over 2 s is cold: listed apart, not counted.`)
  const budgetsFlag = input.find(arg => arg === "--budgets" || arg.startsWith("--budgets="))
  if ((budgetsFlag && runs.length < 1) || (!budgetsFlag && runs.length > 2)) throw new CliFailure("CI_USAGE_ERROR", ExitCode.usage, "Use ci profile [<step, run or commit>], ci profile <run> <step>, ci profile <run> <after run>, or ci profile <run>... --budgets")
  const { onlyOf, profileOf, renderProfile, renderTimeline, runIdOf, timelineOf } = await import("./profile.ts")
  const oneTrace = () => new CliFailure("CI_USAGE_ERROR", ExitCode.usage, "--format=otlp is for one run: ci profile [<run or commit>] [<step>] --format=otlp")
  if (budgetsFlag) {
    if (otlp) throw oneTrace()
    const path = budgetsFlag.includes("=") ? resolve(cwd, budgetsFlag.slice("--budgets=".length)) : join(gitOptional(cwd, "rev-parse", "--show-toplevel") ?? cwd, budgetsFile)
    const budgets = await projectBudgets(path)
    if (!budgets) throw new CliFailure("CI_USAGE_ERROR", ExitCode.usage, `No budgets at ${path}`)
    const { checkBudgets, phasesOf, renderBudgets } = await import("./budgets.ts")
    const connection = hostConnection(cwd)
    const report = checkBudgets(budgets, await Promise.all(runs.map(async run => phasesOf(runIdOf(run), await runEvents(connection, runIdOf(run))))))
    if (format === "text") console.log(renderBudgets(report))
    if (!report.ok) throw new CliFailure("CI_WORKFLOW_FAILED", ExitCode.workflowFailure, `Over budget: ${report.failures.join("; ")}`, report)
    if (format === "json") console.log(JSON.stringify({ schemaVersion: 1, ok: true, command: "profile", budgets: report }))
    return
  }
  const root = gitOptional(cwd, "rev-parse", "--show-toplevel"), records = localRuns(cacheRoot(root ?? cwd)), last = root ? lastPush(root) : undefined
  // A step of that run, or without one, of the last run or push here that had it. Before a commit of the same name.
  const step = runs.length === 2 ? await stepOfRun(runs[0]!, runs[1]!, records) : runs[0] === undefined ? undefined : stepHere(runs[0], records, last)
  const local = step ? step.run : runs.length > 1 ? undefined : localRun(root ?? cwd, runs[0])
  if (local) {
    const asked = step && stepNamed(local, step.id), from = asked?.status === "reused" ? asked.from : undefined
    // What a reused step took is in the run that did the work.
    const did = from === undefined ? undefined : records.find(run => run.id === from), run = did ?? local
    const lanes = asked && neededBy(run, asked.id), timeline = lanes ? onlyOf(localTimeline(run), lanes) : localTimeline(run)
    if (otlp) return console.log(JSON.stringify((await import("./otlp.ts")).otlpOf(run, localTimeline(run), { began: run.at, name: run.command, version: cliVersion(), only: lanes })))
    if (format === "json") return console.log(JSON.stringify({ schemaVersion: 2, ok: run.ok, command: "profile", ...(asked ? { step: asked.id, ...(from === undefined ? {} : { reusedIn: local.id }) } : {}),
      ...runJson(lanes ? { ...run, steps: run.steps.filter(({ id }) => lanes.has(id)), calls: run.calls.filter(call => call.step !== undefined && lanes.has(call.step)) } : run, true) }))
    if (asked?.status === "reused") console.log(`${asked.id} reused${from === undefined ? "" : ` from ${from}`}${asked.thenMs === undefined ? "" : ` · ${(asked.thenMs / 1000).toFixed(1)} s then`}`)
    if (asked?.status === "reused" && !did) return console.log(`The run that did the work isn't kept here. To run it again: ci run ${runs.at(-1)} --force`)
    return console.log(`${asked ? `${asked.id} · ` : ""}${run.command} · ${new Date(run.at).toLocaleString()} · ${run.id}\n${whyLines(asked ? run.steps.filter(({ id }) => id === asked.id) : run.steps, run.steps).map(line => `${line}\n`).join("")}${renderTimeline(timeline, { colour: inColour(), ...(asked ? { leastMs: 10 } : {}) })}`)
  }
  // Neither a step that ran here, a commit nor a run: nothing to look back at.
  const name = step ? undefined : runs.length === 2 ? await namesRun(runs[1]!, root) ? undefined : runs[1] : runs[0] !== undefined && !await namesRun(runs[0], root) ? runs[0] : undefined
  if (name !== undefined) {
    const run = `ci run ${name}`
    if (otlp) throw new CliFailure("CI_USAGE_ERROR", ExitCode.usage, `${name} hasn't run yet, so it has no trace: ${run}`)
    return console.log(format === "json" ? JSON.stringify({ schemaVersion: 2, ok: true, command: "profile", step: name, steps: [], more: run }) : `${name} hasn't run ${runs.length === 2 ? `in ${runs[0]}` : "here"} yet: ${run}`)
  }
  const connection = hostConnection(cwd)
  if (runs.length < 2 || step) {
    const { runs: found, revision, ciSeconds, times } = await profiledRuns(connection, cwd, step?.asked ?? (step ? undefined : runs[0]), step !== undefined)
    const whole = timelineOf(found, times, (ciSeconds ?? 0) * 1000)
    if (!whole.runs.length && ciSeconds === undefined) throw new CliFailure("CI_REMOTE_FAILED", ExitCode.workflowFailure, `The host has no run of ${revision?.slice(0, 7) ?? runs[0]}`)
    const run = await hostRun(found, whole, times, new URL(connection.remoteUrl).origin), asked = step && run.steps.find(({ id }) => id === step.id)
    const lanes = step && neededBy(run, step.id), timeline = lanes ? onlyOf(whole, lanes) : whole
    if (otlp) {
      // The timeline's 0, as in timelineOf.
      const began = times?.stored ?? Math.min(...found.flatMap(({ events }) => events.map(({ timestamp }) => timestamp)))
      if (!Number.isFinite(began) || step && !asked) throw new CliFailure("CI_REMOTE_FAILED", ExitCode.workflowFailure, `${step ? `${step.id} hasn't run there` : "No run: earlier results answered it"}, so it has no trace`)
      const { otlpOf, stillGoing } = await import("./otlp.ts")
      return console.log(JSON.stringify(otlpOf(run, whole, { going: stillGoing(found), began, name: "CI", revision, version: cliVersion(), only: lanes })))
    }
    if (format === "json") return console.log(JSON.stringify({ schemaVersion: 2, ok: run.ok, command: "profile", ...(step ? { step: step.id } : {}), ...(revision ? { revision } : {}),
      ...runJson(lanes ? { ...run, steps: run.steps.filter(({ id }) => lanes.has(id)), calls: run.calls.filter(call => call.step !== undefined && lanes.has(call.step)) } : run, true) }))
    if (step && !asked) return console.log(`${step.id} hasn't run in ${runs[0]}: ci run ${step.id}`)
    if (revision) console.log(`commit ${revision.slice(0, 7)}${ciSeconds === undefined ? "" : `: CI ${ciSeconds.toFixed(1)} s after the code was stored`}`)
    if (asked?.status === "reused") return console.log(`${asked.id} reused in ${run.id}: nothing it reads changed`)
    if (asked?.status === "skipped" || asked && !timeline.runs.length) return console.log(`${asked.id} didn't run in ${run.id}${asked.why ? `: it ${whyText(asked.why)}` : ""}`)
    for (const line of whyLines(asked ? [asked] : run.steps, run.steps)) console.log(line)
    if (timeline.runs.length || timeline.push) console.log(renderTimeline(timeline, { colour: inColour(), ...(step ? { leastMs: 10 } : {}) }))
    if (!timeline.runs.length) console.log("No run: earlier results answered it.")
    return
  }
  if (otlp) throw oneTrace()
  const profiles = await Promise.all(runs.map(async run => profileOf(runIdOf(run), await runEvents(connection, runIdOf(run)))))
  if (format === "json") console.log(JSON.stringify({ schemaVersion: 1, ok: true, command: "profile", runs: profiles }))
  else console.log(renderProfile(profiles[0]!, profiles[1]))
}

/** `ci merge [-m <message>] [--into <branch>] [--to <remote>]`: land the current branch on
 * the default branch as one squashed commit, with a `git push` the host gates. The branch
 * must be committed; an unpushed branch is pushed with the merge. */
const runMerge = async (input: ReadonlyArray<string>, cwd: string, detected: OutputFormat): Promise<void> => {
  const usage = "Use ci merge [-m <message>] [--into <branch>] [--to <git remote>]"
  const { values } = (() => {
    try {
      return parseArgs({ args: [...input], options: { format: { type: "string" },
        into: { type: "string" }, to: { type: "string" }, message: { type: "string", short: "m" } }, allowPositionals: false })
    } catch (error) {
      throw new CliFailure("CI_USAGE_ERROR", ExitCode.usage, `${error instanceof Error ? error.message : error}. ${usage}`)
    }
  })()
  if (values.format !== undefined && values.format !== "text" && values.format !== "json")
    throw new CliFailure("CI_USAGE_ERROR", ExitCode.usage, "ci merge supports --format=text or --format=json")
  const format: OutputFormat = (values.format as OutputFormat | undefined) ?? detected
  const root = gitOptional(cwd, "rev-parse", "--show-toplevel")
  if (!root) throw new CliFailure("CI_USAGE_ERROR", ExitCode.usage, "ci merge runs inside a Git repository")
  if (git(root, "status", "--porcelain"))
    throw new CliFailure("CI_BRANCH_DIRTY", ExitCode.usage, "You have uncommitted changes. Commit them, then ci merge.")
  const connection = hostConnection(cwd)
  const name = values.to ?? hostRemoteName(root, connection)
  const target = pushTarget(root, name, connection, line => { if (format === "text") console.log(line) })
  const env = hostGitEnvironment(new URL(connection.remoteUrl).origin)
  const current = gitOptional(root, "symbolic-ref", "--quiet", "--short", "HEAD")
  const remote = remoteHead(root, target, env, [current, values.into].filter(branch => branch !== undefined))
  const into = values.into ?? remote?.defaultBranch
  if (!into) throw new CliFailure("CI_REMOTE_UNAVAILABLE", ExitCode.providerUnavailable, `Could not read ${name}'s default branch; pass --into <branch>`)
  if (!current) throw new CliFailure("CI_USAGE_ERROR", ExitCode.usage, "Check out the branch to merge")
  if (current === into) throw new CliFailure("CI_USAGE_ERROR", ExitCode.usage, `You are on ${into}: ci push (or git push) lands it`)
  const head = git(root, "rev-parse", "HEAD")
  // An unpushed branch goes up with the merge, so the host has what lands.
  const unpushed = remote?.at(current) !== head
  // Each question to the host takes a second or more: it is asked for commits only when this clone lacks the one it needs.
  const listed = remote?.at(into), here = listed !== undefined && gitOptional(root, "rev-parse", "--verify", "--quiet", `${listed}^{commit}`) !== undefined
  const base = here ? listed : remote && !listed ? undefined : gitFetch(root, target, `refs/heads/${into}`, env)
  if (base && gitOptional(root, "merge-base", "--is-ancestor", base, head) === undefined)
    throw new CliFailure("CI_BRANCH_MOVED", ExitCode.workflowFailure,
      `${into} is at ${base.slice(0, 7)}, which ${current} does not contain. Rebase onto it (git pull --rebase ${name} ${into}), git push, and try again.`)
  if (base === head) throw new CliFailure("CI_USAGE_ERROR", ExitCode.usage, `Nothing to merge: ${into} is already at ${head.slice(0, 7)}`)
  const message = values.message ?? `${current}\n\n${git(root, "log", "--format=* %s", base ? `${base}..${head}` : head)}`
  // Same files as HEAD, one commit on top of the default branch.
  const revision = execFileSync("git", ["commit-tree", `${head}^{tree}`, ...(base ? ["-p", base] : []), "-F", "-"], { cwd: root, input: message, encoding: "utf8" }).trim()
  await pushThroughHost({ root, target, env, format, connection, command: "merge", revision, branch: into,
    refspecs: [`${revision}:refs/heads/${into}`, ...(unpushed ? [`${head}:refs/heads/${current}`] : [])],
    ...(unpushed ? { alongside: current } : {}) })
}

/** `ci approve <commit>.<question>`, `ci reject …`: pass on a person's answer to the question a commit's run waits on,
 * then follow the run to its end. The same route and sign-in as the question `ci push` asks in a terminal. */
const runAnswer = async (command: "approve" | "reject", input: ReadonlyArray<string>, cwd: string, detected: OutputFormat): Promise<void> => {
  const usage = `Use ci ${command} <commit>.<question> [--branch <branch>] [--to <git remote>]`
  const { values, positionals } = (() => {
    try { return parseArgs({ args: [...input], options: { format: { type: "string" }, branch: { type: "string" }, to: { type: "string" }, help: { type: "boolean", short: "h" } }, allowPositionals: true }) }
    catch (error) { throw new CliFailure("CI_USAGE_ERROR", ExitCode.usage, `${error instanceof Error ? error.message : error}. ${usage}`) }
  })()
  if (values.help) return console.log(`Usage: ci ${command} [<commit>[.<question>]] [--branch <branch>] [--to <git remote>] [--format=text|json]

Pass on a person's ${command === "approve" ? "yes" : "no"} to the question a commit's run waits on, then follow the run
to its end: exit 0 only when it passed. The push that asked prints the command, such as
ci ${command} 7b3e19d.3fa92c. Without the question it answers nothing and lists the commands
of those that wait. The commit's run on the protected branch comes first, then the
checked-out branch's; --branch names another.`)
  if (positionals.length > 1 || values.format !== undefined && values.format !== "text" && values.format !== "json") throw new CliFailure("CI_USAGE_ERROR", ExitCode.usage, usage)
  const format: OutputFormat = (values.format as OutputFormat | undefined) ?? detected
  const [asked = "HEAD"] = positionals, began = Date.now(), [, named = asked, code] = /^(.+)\.([0-9a-f]{6})$/.exec(asked) ?? []
  const root = gitOptional(cwd, "rev-parse", "--show-toplevel")
  if (!root) throw new CliFailure("CI_USAGE_ERROR", ExitCode.usage, `ci ${command} runs inside a Git repository`)
  const connection = hostConnection(cwd), origin = new URL(connection.remoteUrl).origin
  const name = values.to ?? hostRemoteName(root, connection)
  const target = pushTarget(root, name, connection, line => { if (format === "text") console.log(line) })
  const env = hostGitEnvironment(origin)
  const main = remoteHead(root, target, env)?.defaultBranch
  // A new project's branch may be there before its protected branch.
  if (!main && !values.branch) throw new CliFailure("CI_REMOTE_UNAVAILABLE", ExitCode.providerUnavailable, `Could not read ${name}'s default branch`)
  const find = () => gitOptional(root, "rev-parse", "--verify", "--quiet", "--end-of-options", `${named}^{commit}`)
  // The host may have landed it as another commit than the one pushed, which this clone doesn't have yet.
  const revision = find() ?? (gitFetch(root, target, `refs/heads/${values.branch ?? main}`, env), find())
  if (!revision) throw new CliFailure("CI_USAGE_ERROR", ExitCode.usage, `There is no one commit ${named} here or on ${values.branch ?? main}. ${usage}`)
  const short = revision.slice(0, 7), current = gitOptional(root, "symbolic-ref", "--quiet", "--short", "HEAD")
  const branches = values.branch ? [values.branch] : [...new Set([main, current])].filter(branch => branch !== undefined)
  for (const branch of branches) {
    const stop = new AbortController()
    // The run's lines wait until its first one has said what was answered.
    let show = (line: string) => { held.push(line) }
    const held: string[] = []
    let answering: Promise<object> | undefined
    const answer = async (id: string) => {
      const { waiting, questions } = await (await import("./answer.ts")).questionsOf(`${origin}/runs/${id}/events`, connection.requestHeaders)
      const chosen = questions.find(({ requestId }) => CIInternal.questionCode(id, requestId) === code)
      if (!waiting.length)
        return { answered: null, note: chosen ? `${chosen.title} for ${short} on ${branch} was answered before: nothing sent` : `Nothing waits for an answer for ${short} on ${branch}: nothing sent` }
      if (!chosen || !waiting.includes(chosen)) {
        const commands = waiting.map(({ title, stepId, requestId }) => ({ stepId, title, command: CIInternal.answerCommand(command, { commit: revision, ...(branch === main ? {} : { branch }), code: CIInternal.questionCode(id, requestId) }) }))
        throw new CliFailure("CI_APPROVAL_UNNAMED", ExitCode.workflowFailure,
          `Nothing was answered: ${chosen ? `${chosen.title} was answered before` : code ? `no question of ${short} on ${branch} is ${asked}` : "say which question"}. It waits on:\n${commands.map(({ title, command }) => `  ${title}  ${command}`).join("\n")}`, { waiting: commands })
      }
      const { requestId, title, stepId } = chosen, decision = command === "approve" ? "approved" : "rejected"
      const { ok, late, status } = await sendDecision(new URL(`/runs/${id}/approvals/${encodeURIComponent(requestId)}`, origin), decision, { headers: connection.requestHeaders })
      if (late === CIInternal.hostUpdated) throw new CliFailure("CI_HOST_UPDATED", ExitCode.workflowFailure, `Nothing was answered: ${title} for ${short} on ${branch}. ${late}\n  ${origin}/runs/${id}`)
      if (!ok && !late) throw new CliFailure("CI_REMOTE_FAILED", ExitCode.providerUnavailable, `Could not record the answer (${status}): ${title} still waits`)
      return ok ? { answered: { decision, title, stepId }, note: `${decision === "approved" ? "Approved" : "Rejected"}: ${title} for ${short} on ${branch}` } : { answered: null, note: `${title} for ${short} on ${branch}: ${late}` }
    }
    const shown = new Set<string>()
    const follow = () => gitPush(root, target, [`HEAD:refs/effect-ci/follow/${branch}/${revision}`], env, false, undefined, true, { signal: stop.signal, line: line => {
      const id = line.match(/: run https?:\/\/\S+\/runs\/([A-Za-z0-9_-]+)$/)?.[1]
      if (id && !answering) {
        answering = answer(id)
        answering.then(({ note }: { note?: string }) => {
          if (format !== "text") return
          console.log(note)
          show = line => process.stderr.write(`${line}\n`)
          held.splice(0).forEach(show)
        }, () => stop.abort())
      }
      // Followed again, the run says everything again.
      if (!shown.has(line)) { shown.add(line); show(line) }
    } })
    let result = await follow()
    if (!answering) {
      if (result.lines.length || result.notFound) return reportPush({ root, format, connection, command, revision, branch }, result, began, {})
      continue
    }
    const answered = await answering
    // The host stops following a run that only waits for a person, also when the answer was still on its way.
    for (let again = 0; again < 10 && result.status === 0 && !verdictOf(result) && (!result.approvals.length || result.approvals.some(({ asked }) => asked?.code === code)); again++) result = await follow()
    // Answered: a host that doesn't know it yet would have the person asked again.
    const others = result.approvals.filter(({ asked }) => asked?.code !== code)
    if (others.length < result.approvals.length) {
      const { last: _, ...checks } = result.checks ?? {}
      result = { ...result, approvals: others, ...(result.checks ? { checks: checks as PushedChecks } : {}) }
    }
    return reportPush({ root, format, connection, command, revision, branch }, result, began, answered)
  }
  throw new CliFailure("CI_RUN_NOT_FOUND", ExitCode.workflowFailure, `${short} has no run on ${branches.join(" or ")}. Name the branch it was pushed to: ci ${command} ${short} --branch <branch>`)
}

interface ParsedInvocation {
  readonly command: "list" | "plan" | "run" | "doctor"
  readonly format: OutputFormat
  readonly help: boolean
  readonly target?: string
  readonly targets: ReadonlyArray<string>
  /** One step of the workflow, by its id: it needs no export. */
  readonly step?: string
  /** Steps the run fails with, even where the one asked for goes on without them. */
  readonly needs: ReadonlyArray<string>
  /** A host's plan says that `step` and `needs` are as ci.ts made them. */
  readonly loaded: boolean
  /** Number of `-v` flags: 1 logs step details, 2 or more also logs debug details. */
  readonly verbose: number
  readonly force: boolean
  /** How concurrent steps read: each line named by its step (default), or one step at a time. */
  readonly log: "prefixed" | "grouped"
}

interface StepLog {
  readonly step?: string
  readonly level: string
  readonly message: string
}

// Text goes to stderr, prefixed with the step; JSON collects entries for the document. Made by hand: Effect only calls its
// `log`, and `effect/Logger` loads Effect's streams, a sixth of what `ci run` would load to start.
const stepLogger = (sink: (log: StepLog) => void) => new Set([{ log: options => {
  const step = options.fiber.getRef(CurrentLogAnnotations)["ci.step"]
  const messages = Array.isArray(options.message) ? options.message : [options.message]
  sink({
    ...(step === undefined ? {} : { step: String(step) }),
    level: options.logLevel,
    message: messages.map(message => typeof message === "string" ? message : JSON.stringify(message)).join(" "),
  })
} } as Logger<unknown, void>])

const printStepLog = (log: StepLog) => {
  process.stderr.write(`${log.step === undefined ? "" : `[${log.step}] `}${log.message}\n`)
}

/** Host settings only matter to the commands that talk to the host. */
const rejectEnvFile = (args: ReadonlyArray<string>): void => {
  for (const argument of args) {
    if (argument === "--") return
    if (argument === "--env-file" || argument.startsWith("--env-file="))
      throw new CliFailure("CI_USAGE_ERROR", ExitCode.usage, "--env-file only applies to push, merge, ssh, doctor and oidc")
  }
}

const parseInvocation = (
  args: ReadonlyArray<string>,
  onFormat?: (format: OutputFormat) => void,
): ParsedInvocation => {
  let parsed: ReturnType<typeof parseArgs>

  const early = args.find(argument => argument.startsWith("--format="))?.slice("--format=".length)
  if (early === "text" || early === "json") onFormat?.(early)
  rejectEnvFile(args)
  try {
    parsed = parseArgs({
      args: [...args],
      allowPositionals: true,
      options: {
        format: { short: "f", type: "string" },
        agent: { type: "boolean" },
        help: { short: "h", type: "boolean" },
        verbose: { short: "v", type: "boolean", multiple: true },
        force: { type: "boolean" },
        log: { type: "string" },
        step: { type: "string" },
        needs: { type: "string", multiple: true },
        loaded: { type: "boolean" },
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

  const log = parsed.values.log ?? "prefixed"
  if (log !== "prefixed" && log !== "grouped")
    throw new CliFailure("CI_USAGE_ERROR", ExitCode.usage, `Unknown --log: ${log}. Expected prefixed or grouped.`)

  // Retain an explicit output contract even if later semantic validation fails.
  onFormat?.(format)

  const [first] = parsed.positionals
  const command = first === "list" || first === "plan" || first === "run" || first === "doctor"
    ? first
    : "run"
  const requested = command === "run" && first && first !== "run"
    ? parsed.positionals
    : parsed.positionals.slice(1)
  if (requested.length > 32) throw new CliFailure(
    "CI_USAGE_ERROR", ExitCode.usage, "Select at most 32 targets",
  )
  const targets = [...new Set(requested)]
  const target = targets.length === 1 ? targets[0] : undefined
  if (parsed.values.force && command !== "run")
    throw new CliFailure("CI_USAGE_ERROR", ExitCode.usage, "--force only applies to ci run")

  const step = parsed.values.step as string | undefined
  if (parsed.values.loaded && step === undefined) throw new CliFailure("CI_USAGE_ERROR", ExitCode.usage, "--loaded only applies to ci run --step <id>")
  if (parsed.values.needs !== undefined && step === undefined) throw new CliFailure("CI_USAGE_ERROR", ExitCode.usage, "--needs only applies to ci run --step <id>")
  if (step !== undefined && (command !== "run" || !step))
    throw new CliFailure("CI_USAGE_ERROR", ExitCode.usage, "--step takes the id of a step to run: ci run --step <id>")

  if (command === "doctor" && (targets.length || format === "mermaid" || format === "dot"))
    throw new CliFailure("CI_USAGE_ERROR", ExitCode.usage, `Use ci doctor [--format=text|json]; it checks host access without running work`)

  if (command === "list" && targets.length) {
    throw new CliFailure(
      "CI_USAGE_ERROR",
      ExitCode.usage,
      "list does not accept a target",
    )
  }

  return {
    command,
    format,
    help: parsed.values.help === true,
    targets,
    verbose: (parsed.values.verbose as boolean[] | undefined)?.length ?? 0,
    force: parsed.values.force === true,
    log,
    ...(target ? { target } : {}),
    ...(step === undefined ? {} : { step }),
    needs: (parsed.values.needs as ReadonlyArray<string> | undefined) ?? [],
    loaded: parsed.values.loaded === true,
  }
}

const help = (workflowId: string): string => `Effect CI: ${workflowId}

Usage:
  ci setup [--name <host>]      Deploy or update your Effect CI host on Cloudflare (after cf auth login)
  ci setup --plan               Preview infrastructure changes
  ci secrets                    List the host's secrets and where each may go
  ci secrets set <NAME> --host <host>  Set one, from stdin or a hidden prompt (ci secrets remove <NAME>)
  ci connect github             Connect GitHub repositories: each push runs on the host, its result shows on the commit
  ci teardown [--name <host>]   List what setup created; --yes deletes it
  ci login [url]                Sign in to your Effect CI host (Cloudflare Access) and remember it
  ci git-credential get         Git's credential helper for the host (ci login installs it)
  ci push [--to <git remote>]   Push HEAD to Cloudflare Artifacts and follow its CI run
                                (on the default branch: it moves only once the commit passed)
  ci merge [-m <message>] [--into <branch>] [--to <git remote>]
                                Squash this branch onto the default branch (pushing it first), only once it passed
  ci approve <commit>.<question>  Pass on a person's yes to a question a run waits on, and follow the run
  ci reject <commit>.<question>   The same with their no
  ci ssh <check> [-- <command>]  Run a failed check of your last push again, and get into its machine
  ci profile <run> [<after run>]  Where a host run's time went, per phase (two runs: before → after)
  ci feedback                   How to tell us about a paper cut in effect-ci (for agents and people)
  ci feedback send --title <title> --actual <what happened> [--dry-run|--yes|--web]
                                Open a GitHub issue about it, with gh or in the browser
  ci oidc [--worker <name>] [--scopes <list>] -- <deploy command>
  ci                            Show this help and project targets
  ci --version [-v]             Print the running effect-ci version (-v: which install runs)
  ci run [targets...] [--force] [--log=prefixed|grouped] [--format=text|json]
  ci run --step <id> [--needs <id>]  Run one step by its id, exported or not; fail when a needed one does
  ci plan [targets...] [--format=text|json|mermaid|dot]
  ci list [--format=text|json]
  ci doctor [--format=text|json]  Check host access without starting a run
  ci run path/to/workflow.ts [target]
  ci --workflow path/to/workflow.ts [run|plan|list] [target]
  ci --workflow path/to/package [run|plan|list] [target]
  ci --env-file path/to/.env push  Load host settings (push, merge, approve, profile, ssh, doctor, oidc)

Commands:
  oidc    Enable repository deployment, or run a command with temporary credentials
  push    Run the commit on your host: the remote check before you merge
  run     Execute the default workflow here, or fan out to the selected exported steps
  plan    Resolve the graph of each event without executing commands
  list    List runnable commands for this project

Examples:
  ci run                        Execute the whole default workflow
  ci run test build             Run both goals with their shared dependencies
  ci run build -v               Also log step details (stderr, or "logs" in JSON); -vv adds debug
  ci run deploy --force         Skip cache reuse, including Vite+ task caches
  ci plan                       Inspect the whole workflow without executing
  ci plan --format=mermaid      Print its Mermaid graph
  ci plan --format=dot          Print its Graphviz DOT graph
  ci list                       Discover exact commands to run
  AI_AGENT=demo ci list         Preview automatic agent-friendly JSON

Without an explicit path, ci discovers .agents/ci.ts from the current directory
or one of its parents.
Without one, or with an empty one, package.json scripts and Vite+ tasks are the
steps, and a run needs a step name.
Run always runs here (a laptop, an agent sandbox, or the host's container) with
the same commands and caches; only ci push runs a commit on the host.
A global ci runs the project's own installed effect-ci when there is one
(except setup); --no-local or EFFECT_CI_NO_LOCAL=1 keeps the global CLI.
Output defaults to JSON for a directly detected coding agent and text otherwise.
Detection uses @vercel/detect-agent, including AI_AGENT and tool-specific signals.
No agent flag is needed. An explicit --format always wins.`

const entryExtensions = ["ts", "mts", "js", "mjs"] as const
const workflowCandidates = entryExtensions.map((extension) => join(".agents", `ci.${extension}`))
const findWorkflow = (cwd: string): string | undefined => {
  let directory = resolve(cwd)

  while (true) {
    for (const name of workflowCandidates) {
      const candidate = join(directory, name)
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
        : `No .agents/ci.ts found from ${resolve(cwd)}`,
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
    return { args: selected.args, path: join(selected.path, ".agents/ci.ts"),
      program: inferJavaScriptProgram(selected.path, parseInvocation(selected.args)) }
  }
  // Empty markers also work in CommonJS packages, where import otherwise yields default {}.
  if (basename(selected.path).startsWith("ci.") && readFileSync(selected.path, "utf8").trim() === "") {
    return { args: selected.args, path: selected.path,
      program: inferJavaScriptProgram(projectRoot(selected.path), parseInvocation(selected.args)) }
  }
  reportCode(CIInternal.codeUsed)
  followWorkflowCode(pathToFileURL(selected.path).href)
  const began = Date.now()
  const module = await import(pathToFileURL(selected.path).href) as Readonly<Record<string, unknown>> & {
    readonly default?: CI.Workflow<unknown>
    readonly local?: CI.RunConfiguration | ((context: LocalContext) => CI.RunConfiguration)
  }

  CIInternal.recordCall(`import ${basename(selected.path)}`, began)

  if (!module.default && basename(selected.path).startsWith("ci.")) {
    return {
      args: selected.args,
      path: selected.path,
      program: inferJavaScriptProgram(projectRoot(selected.path), parseInvocation(selected.args)),
    }
  }

  if (!module.default || CIInternal.surelyNoWorkflow(module.default))
    throw new CliFailure("CI_WORKFLOW_INVALID", ExitCode.usage, CIInternal.notAWorkflow(selected.path, module))

  // CI.on has no name: a default export is the project's, a named export its export name.
  for (const [name, value] of Object.entries(module))
    if (CIInternal.isWorkflow(value)) CIInternal.nameWorkflow(value, name === "default" ? projectName(projectRoot(selected.path)) : name)

  return {
    args: selected.args,
    path: selected.path,
    program: {
      steps: module,
      ...(module.local ? { local: module.local } : {}),
      workflow: module.default,
    },
  }
}

/** The project's name: its package.json `name` without a scope, or its directory's. */
const projectName = (root: string): string => {
  try {
    const name = (JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { readonly name?: unknown }).name
    if (typeof name === "string" && name) return name.replace(/^@[^/]+\//, "")
  } catch { /* No package.json: the directory names it. */ }
  return basename(root) || "ci"
}

/** Whether the project's scripts may run in another shell than `sh`. */
const customShell = (root: string): boolean =>
  Object.keys(process.env).some(name => /^p?npm_config_(script_shell|shell_emulator)$/i.test(name)) ||
  [join(root, ".npmrc"), join(root, "pnpm-workspace.yaml"), join(homedir(), ".npmrc")].some(file => existsSync(file) && CIInternal.setsShell(readFileSync(file, "utf8")))

/** The names Turborepo runs in this project: none unless it is Turborepo's root and names `turbo`. */
const turboProject = (root: string, manifest: Parameters<typeof CIInternal.turboProject>[0]): CIInternal.TurboGoals => {
  const read = (name: string) => existsSync(join(root, name)) ? readFileSync(join(root, name), "utf8") : undefined, jsonc = read("turbo.json") === undefined
  try { return CIInternal.turboProject(manifest, read(jsonc ? "turbo.jsonc" : "turbo.json"), read("pnpm-workspace.yaml")) }
  catch (error) { throw new CliFailure("CI_TURBO_CONFIG_INVALID", ExitCode.usage, `Cannot read turbo.json${jsonc ? "c" : ""}: ${error instanceof Error ? error.message : String(error)}`) }
}

/** `asked`: the names a run or a plan was asked for. */
const inferJavaScriptProgram = (root: string, { targets, step, command }: Pick<ParsedInvocation, "targets" | "step" | "command">): Program => {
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
  const scripts = manifest.scripts ?? {}, goals = turboProject(root, manifest)
  // `--step` names one of a push's steps, and which scripts a script starts with depends on what else the push asks for.
  const usual = CIInternal.usualScripts({ ...scripts, ...goals }), asked = targets.length || step === undefined ? targets : usual, runs = command === "run"
  let tasks: ReturnType<typeof vitePlusTasks> = { names: [], dependencies: {}, known: [] }
  // A script's step is the same whatever vite.config.ts says. Under a tracer, as on a host, a script runs as itself, not
  // through Vite+: loading that file would take 0.6 s there and count as a file every check read.
  const scriptsOnly = tracedEnvironment() && runs && asked.length > 0 && asked.every(name => Object.hasOwn(manifest.scripts ?? {}, name))
  if (!scriptsOnly && (manifest.dependencies?.["vite-plus"] || manifest.devDependencies?.["vite-plus"])) {
    const began = Date.now()
    try { tasks = vitePlusTasks(root) }
    catch (error) {
      throw new CliFailure("CI_VITE_PLUS_CONFIG_INVALID", ExitCode.usage,
        `Cannot discover Vite+ tasks. Install project dependencies and check vite.config.ts. ${error instanceof Error ? error.message : String(error)}`)
    } finally { CIInternal.recordCall("load vite.config.ts", began) }
  }
  // Vite+ and Turborepo may both know a name: then Vite+ runs it, as without Turborepo.
  const turbo = Object.fromEntries(Object.entries(goals).filter(([name]) => !tasks.names.includes(name)))
  const names = [...new Set([...Object.keys(scripts), ...tasks.names, ...Object.keys(turbo)])]

  if (names.length === 0) {
    throw new CliFailure(
      "CI_ZERO_CONFIG_NO_TASKS",
      ExitCode.usage,
      "Zero-config CI found no package.json scripts, Vite+ run.tasks or Turborepo tasks",
    )
  }

  const wanted = asked.length ? asked : names
  return { usual, ...CI.fromPackageJson(manifest, {
    tasks: tasks.names,
    taskDependencies: tasks.dependencies,
    dependencySteps: tasks.known,
    // A host's sandbox asks the same of the pushed commit (plan-isolate.ts).
    ...(!customShell(root) ? { chains: CIInternal.scriptChains(Object.fromEntries(Object.entries(scripts).filter(([name]) => !Object.hasOwn(turbo, name))), tasks.dependencies, wanted) } : {}),
    ...(Object.keys(turbo).length ? { turbo: { goals: turbo, asked: wanted, whole: CIInternal.onHost() && !runs } } : {}),
  }) }
}

const printJson = (value: unknown): void => {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`)
}

const projectRoot = (workflowPath: string): string => {
  // .agents/ci.ts and any workflow under .agents/ (such as .agents/ci/deploy.ts)
  // belong to the directory that holds .agents.
  const directories = dirname(workflowPath).split(sep)
  const agents = directories.lastIndexOf(".agents")
  return agents > 0 ? directories.slice(0, agents).join(sep) || sep : dirname(workflowPath)
}

/** The host's own event fields, such as a Schedule's cron and scheduledTime. Malformed JSON carries none. */
const hostEventPayload = (text: string): unknown => {
  try { return JSON.parse(text) } catch { return undefined }
}

/** The branch, commit and uncommitted changes of a local checkout. Outside Git, none. */
const localCheckout = (root: string): { readonly ref?: string; readonly sha?: string; readonly dirty?: boolean } => {
  const git = (...args: ReadonlyArray<string>) => {
    try {
      return execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim()
    } catch { return undefined }
  }
  const sha = git("rev-parse", "--verify", "HEAD")
  if (!sha) return {}
  const ref = git("symbolic-ref", "-q", "HEAD")
  return { ...(ref ? { ref } : {}), sha, dirty: git("status", "--porcelain") !== "" }
}

/** Someone said what started this: the plan is of that event alone. */
const eventGiven = () => { const started = CIInternal.startedWith(); return !!(started.EFFECT_CI_EVENT ?? started.GITHUB_EVENT_NAME ?? started.GITHUB_REF) }

const defaultLocalOptions = (root: string, format: OutputFormat, notified: CI.Workflow<unknown>, source: CI.SourceService = {
  checkout: Effect.sync(() => CI.Workspace.local(root)),
  reference: { kind: "local", path: root },
}): CI.RunConfiguration => {
  // The event, branch and commit are hidden from the workflow (hideVariables), not from us.
  const started = CIInternal.startedWith()
  const event = started.EFFECT_CI_EVENT ?? started.GITHUB_EVENT_NAME
  const revision = started.EFFECT_CI_REVISION ?? started.GITHUB_SHA
  const repository = process.env.GITHUB_REPOSITORY
  let payload: unknown
  try {
    const path = started.GITHUB_EVENT_PATH
    if (path && lstatSync(path).isFile() && lstatSync(path).size <= 4_194_304)
      payload = JSON.parse(readFileSync(path, "utf8"))
  } catch { /* Missing metadata cannot authorize skipping work. */ }
  const comparison = started.EFFECT_CI_BASE_REVISION
    ? { base: started.EFFECT_CI_BASE_REVISION, ...(revision ? { head: revision } : {}) }
    : githubSourceComparison(event ?? "push", payload, revision)
  // Only a person at a terminal reading text output can answer; agents and CI keep the environment.
  const prompt = format === "text" && process.stdin.isTTY && process.stdout.isTTY ? terminalApprovalPrompt : undefined
  // A notifier can answer with one tap: from this machine, or through EFFECT_CI_APPROVAL_URL from another device.
  let links: Promise<LocalApprovalLinks> | undefined
  const approval = environmentApprovalHandler(started, prompt,
    ["ci", ...process.argv.slice(2).filter(arg => arg !== "--no-local")].join(" "),
    CIInternal.notifiersOf(notified).length > 0 && (prompt || started.EFFECT_CI_APPROVAL_URL) ? () => links ??= startApprovalLinks(started) : undefined, CIInternal.slackChannelOf(notified))

  // Only a trusted runner's evidence lets a check skip: in the host's container, the
  // host's own receipts; elsewhere, Git notes signed by a trusted runner (check-evidence.ts).
  const checkCache = CIInternal.onHost()
    ? hostTrustedCheckCache() : environmentCheckCache(root)

  const provider: CI.EventProvider = process.env.GITHUB_ACTIONS === "true" ? "github"
    : CIInternal.onHost() ? "cloudflare" : "local"

  const reference: CI.SourceReference | undefined = repository && revision
    ? { kind: "git", repository: `https://github.com/${repository}.git`, revision }
    : event === undefined && !CIInternal.onHost()
    ? source.reference
    : undefined

  // A GitHub Actions job's own page; notifiers link it as the run's dashboard.
  const detailsUrl = process.env.GITHUB_ACTIONS === "true" && process.env.GITHUB_SERVER_URL && repository && process.env.GITHUB_RUN_ID
    ? `${process.env.GITHUB_SERVER_URL}/${repository}/actions/runs/${process.env.GITHUB_RUN_ID}` : undefined

  return {
    approval,
    ...(detailsUrl ? { detailsUrl } : {}),
    ...(checkCache ? { checkCache } : {}),
    env: process.env.NODE_ENV ?? (process.env.CI ? "test" : "development"),
    // A plain local run has no provider event name: it is a Push of the local branch with raw: { provider: "local" }.
    event: CIInternal.eventFromName(event ?? "push", {
      ...(event ? {} : { unnamed: true }),
      provider,
      ...(provider === "local" ? localCheckout(root) : {}),
      ...(event && event === started.GITHUB_EVENT_NAME && payload !== undefined ? { payload }
        : event && started.EFFECT_CI_EVENT_PAYLOAD ? { payload: hostEventPayload(started.EFFECT_CI_EVENT_PAYLOAD) } : {}),
      ...(reference ? { source: reference } : {}),
      ...(comparison ? { comparison } : {}),
      ...(started.GITHUB_REF ? { ref: started.GITHUB_REF } : {}),
      ...(revision ? { sha: revision } : {}),
    }),
    source,
  }
}

/** The question a run stopped on, and the variable that answers it. */
const approvalDetails = (error: CI.ApprovalError, request: CI.ApprovalRequest) => {
  const [environment] = approvalEnvironmentNames({ stepId: error.stepId, title: request.title })
  return { id: approvalId({ stepId: error.stepId, title: request.title }), title: request.title, environment }
}

const classifyFailure = (error: unknown): CliFailure => {
  if (error instanceof CliFailure) return error
  if (error instanceof FeedbackUsage) return new CliFailure(error.code, ExitCode.usage, error.message)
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

const requireTarget = (targets: ReadonlyArray<string>): void => {
  if (!targets.length) throw new CliFailure("CI_STEP_REQUIRED", ExitCode.usage,
    "Choose a step: ci run <step>. Use ci list to see available steps.")
}

const selectedWorkflow = (
  program: Program,
  targets: ReadonlyArray<string>,
): CI.Workflow<unknown> => {
  if (!targets.length) return program.workflow
  const available = runTargets(program.steps)
  // Validate the entire selection before running any step.
  const selected = targets.map(target => {
    const step = available[target]
    if (!step) throw new CliFailure(
      "CI_UNKNOWN_TARGET", ExitCode.usage, `Unknown target: ${target}${Object.keys(available).length === 0
        ? ". No exported steps were found; export CI steps from your workflow to select them by name." : ""}`,
      { available: Object.keys(available).sort() },
    )
    return step
  })
  const [first] = selected
  // An exported workflow selected alone runs as itself, under its own id.
  if (selected.length === 1 && CIInternal.isWorkflow(first)) return first
  const goal = (target: Target) => CIInternal.isWorkflow(target) ? target.effect : target
  return CI.workflow(`${program.workflow.id}/${targets.join("+")}`,
    // Selected targets are independent goals.
    selected.length === 1 ? goal(first!) : Effect.forEach(selected, goal, { concurrency: "unbounded", discard: true }))
    // `ci run deploy` notifies wherever the default workflow does.
    .pipe(CI.provide(...CIInternal.notifiersOf(program.workflow)))
}

/** On a host: the run's checks that failed so far. The workflow may ask for a step only then. */
const failedChecks = (): ReadonlyArray<CIInternal.FailedCheck> | undefined => {
  const text = CIInternal.givenVariable("EFFECT_CI_FAILED_CHECKS")
  return text === undefined ? undefined : JSON.parse(text) as ReadonlyArray<CIInternal.FailedCheck>
}

/** The workflow's own step `id`, for this run's event: found by planning it, so it needs no export, and
 * another step with that id, or the step before a `CI.rollback` was added, never stands in for it.
 * `needs` are steps the workflow asks for that `id` runs too: one it didn't get to runs after it. */
const stepWorkflow = async (workflow: CI.Workflow<unknown>, id: string, needs: ReadonlyArray<string>, loaded: boolean, workflowPath: string, options: CI.RunOptions): Promise<CI.Workflow<unknown>> => {
  // The host's plan already found it, as ci.ts made it. Run by itself, as an exported one: the workflow's code doesn't run here, so it leaves
  // nothing behind, and only what the step reads of the event counts. Not where that code may hand it something.
  if (loaded) {
    const { loadedSteps } = CIInternal, step = loadedSteps.get(id), others = needs.map((other) => loadedSteps.get(other))
    if (step && others.every((other) => other !== undefined) && handedValues(workflowPath) === undefined) return oneStep(workflow, id, step, others)
  }
  const asked = new Map<string, CIInternal.AskedStep>(), reached = Deferred.makeUnsafe<void>(), over = Deferred.makeUnsafe<void>()
  const plan = Effect.runFork(CI.run(CI.workflow(workflow.id, workflow.effect.pipe(Effect.provideService(CIInternal.StepsAsked, asked), Effect.provideService(MinimumLogLevel, "None"))), {
    ...options, mode: "plan", output: "silent", onEvent: () => {}, onAttempt: () => {},
  }).pipe(Effect.provideService(CIInternal.ChecksAsked, failedChecks()),
    Effect.provideService(CIInternal.StepReached, { id, ready: () => needs.every((other) => asked.has(other)), over: Effect.andThen(Deferred.succeed(reached, undefined), Deferred.await(over)) })))
  await Effect.runPromise(Effect.raceFirst(Fiber.join(plan), Deferred.await(reached))).catch((error: unknown) => { if (!asked.has(id)) throw error })
  const found = asked.get(id)
  if (!found) throw new CliFailure("CI_UNKNOWN_TARGET", ExitCode.usage, `The workflow runs no step '${id}' for this event`, { available: [...asked.keys()].sort() })
  // Planned, it holds what an earlier step returns in a plan, not what it really returned.
  if (found.inline)
    throw new CliFailure("CI_USAGE_ERROR", ExitCode.usage, `The workflow makes step '${id}' while it runs: move it out of the workflow, or run the whole workflow`)
  const one = oneStep(workflow, id, found.step, needs.flatMap((other) => { const step = asked.get(other); return step && !step.inline ? [step.step] : [] }))
  const given = new Map([...asked].map(([other, { services }]) => [other, services] as const))
  if (![...asked.values()].some(({ provided }) => provided)) return one
  // What the workflow's code used of the event may be what it provides: the step's input too.
  return CI.workflow(one.id, Effect.gen(function* () {
    const event = yield* CI.WorkflowEvent
    for (const field of found.used) if (field === "*") Object.keys(event); else Reflect.get(event, field)
    return yield* one.effect.pipe(Effect.provideService(CIInternal.StepServices, given))
  }).pipe(Effect.ensuring(Effect.andThen(Deferred.succeed(over, undefined), Fiber.interrupt(plan))))).pipe(CI.provide(...CIInternal.notifiersOf(workflow)))
}

const oneStep = (workflow: CI.Workflow<unknown>, id: string, step: CIInternal.AskedStep["step"], others: ReadonlyArray<CIInternal.AskedStep["step"]>): CI.Workflow<unknown> =>
  CI.workflow(`${workflow.id}/${id}`, function* () {
    const value = yield* step
    for (const other of others) yield* other
    return value
  }).pipe(CI.provide(...CIInternal.notifiersOf(workflow)))

const list = (program: Program, format: OutputFormat): void => {
  const targets = Object.keys(runTargets(program.steps)).sort()

  if (format === "json") {
    printJson({
      schemaVersion: 1,
      ok: true,
      command: "list",
      workflow: program.workflow.id,
      targets,
      commands: [...(program.requiresTarget ? [] : ["ci run"]), ...targets.map((target) => `ci run ${target}`)],
    })
    return
  }

  console.log(`Workflow: ${program.workflow.id}`)
  console.log("Run commands:")
  if (!program.requiresTarget) console.log(`  ci run  (whole workflow)`)
  for (const target of targets) console.log(`  ci run ${target}`)
}

export const main = async (
  program: Program,
  args: ReadonlyArray<string> = process.argv.slice(2),
  workflowPath: string = resolve(process.cwd(), ".agents/ci.ts"),
): Promise<ExitCode> => {
  let format: OutputFormat = detectedFormat()
  CIInternal.nameSteps(program.steps ?? {})
  const logs: StepLog[] = []
  // What a failed run reports beside its error: the plan as far as it got, and the question it stopped on.
  let failedPlan: CI.WorkflowPlan | undefined
  // On a host: the one step asked for, and whether it failed itself.
  let only: string | undefined, ownFailure = false, neededFailure = false, crashed = true
  const asked = new Map<string, CI.ApprovalRequest>()
  let runEnded: ((ok: boolean, waiting?: string) => RunRecord | undefined) | undefined
  const waterfall = (ok: boolean, waiting?: string) => {
    const run = runEnded?.(ok, waiting)
    runEnded = undefined
    if (run && format === "text" && !CIInternal.onHost()) console.log(`\n${renderWaterfall(run, { colour: inColour(), columns: process.stdout.columns })}${CIInternal.forceHint(run.steps)}`)
    return run
  }

  try {
    const invocation = parseInvocation(args, value => { format = value })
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
      const connection = remoteConnection(projectRoot(workflowPath))
      await checkHostAccess(connection)
      const host = new URL(connection.remoteUrl).origin
      if (format === "json") printJson({ schemaVersion: 1, ok: true, command: "doctor", host, dispatched: false })
      else console.log(`Host access ready: ${host}. No workflow started.`)
      return ExitCode.success
    }

    if (invocation.command === "plan" && existsSync(workflowPath)) {
      const { inlineSteps } = await import("./inline-steps.ts")
      for (const location of inlineSteps(workflowPath)) {
        console.error(`${location} Move CI.step outside the workflow callback and yield the named step instead.`)
      }
    }

    if (invocation.command === "run" && program.requiresTarget && invocation.step === undefined) requireTarget(invocation.targets)
    const selected = selectedWorkflow(program, invocation.step !== undefined && !invocation.targets.length ? program.usual ?? [] : invocation.targets)

    const root = projectRoot(workflowPath)
    // A host's workspace already is the run's machine (as a GitHub job's runner), so the
    // project's `local` export, a runner for developer machines, does not apply there.
    const overrides = CIInternal.onHost() ? {}
      : typeof program.local === "function"
      ? program.local({ root, workflowPath })
      : program.local ?? {}
    const configured: CI.RunConfiguration = { ...defaultLocalOptions(root, format, selected, overrides.source), ...overrides }
    if (invocation.command === "run" && CIInternal.onHost())
      only = invocation.step ?? (invocation.targets.length === 1 ? CIInternal.stepIdOf(CIInternal.pipedStep(program.steps?.[invocation.targets[0]!]) ?? program.steps?.[invocation.targets[0]!] ?? {}) : undefined)
    // Before any step's code runs, also to find the step by its id.
    const brought = invocation.command === "run" && CIInternal.onHost() ? broughtStep(cacheRoot(root), CIInternal.startedWith()) : undefined
    const workflow = invocation.step === undefined ? selected : await stepWorkflow(selected, invocation.step, invocation.needs, invocation.loaded, workflowPath, configured)
    // A host's plan finds a time limit around a step by running the workflow's code with each step held. Here only where the project's ci.ts may have one.
    if (!CIInternal.onHost() && invocation.step === undefined && [...CIInternal.modules(workflowPath, root)].some(([path, text]) => !path.startsWith("..") && /\.\s*(timeout|race)\w*\s*\(|\{[^}]*\b(timeout|race)\w*[^}]*\}\s*from\s*["']effect/.test(text))) {
      const planned = await Effect.runPromiseExit(CI.run(workflow, { ...configured, mode: "plan", output: "silent", onEvent: () => {}, onAttempt: () => {} }).pipe(
        Effect.provideService(CIInternal.ChecksAsked, []), Effect.provideService(MinimumLogLevel, "None")))
      const error = planned._tag === "Failure" ? Cause.squash(planned.cause) : undefined
      if (error instanceof CIInternal.LimitAroundStep) throw error
    }
    if (invocation.command === "run") CIInternal.ensureStateDirectory(root)
    if (invocation.command === "run" && !CIInternal.onHost()) {
      const { read, folders } = nodeFolders(cacheRoot(root), realpathSync(root)), request = nodeRequest(read, folders)
      if (request && nodeSatisfies(request.version, { version: process.versions.node, lts: process.release.lts }) === false) {
        console.error(`effect-ci: this is Node.js ${process.versions.node}; ${request.source} asks for ${request.version}, which a host uses`)
      }
    }
    const rerun = invocation.command === "run" ? passedSteps(root, CIInternal.startedWith()) : undefined
    let ended: CI.WorkflowAttempt | undefined
    // On a host each check is a run of its own, and the push says how all of them went.
    const onHost = CIInternal.onHost(), followed = invocation.command === "run" ? followRun(["ci", "run", ...invocation.targets].join(" "), !!invocation.force) : undefined
    if (followed) runEnded = (ok, waiting) => failedPlan && followed.end(cacheRoot(root), failedPlan, ok, waiting, !onHost,
      Object.fromEntries(Object.entries(program.steps ?? {}).flatMap(([name, step]) => { const id = CIInternal.stepIdOf(CIInternal.pipedStep(step) ?? step ?? {}); return id ? [[name, id]] : [] })))
    const isolate = makeLocalProjectChecks()
    const localWorkflow = CI.workflow(workflow.id, CIInternal.startsBody(workflow.effect).pipe(
      Effect.provideService(ProjectChecks, isolate.service),
      // Vite+ caches every script; runner workspaces and machines without `vp` use the package manager.
      Effect.provideService(CIInternal.TraceBinary, traceBinary),
      Effect.provideService(CIInternal.StepCacheRoot, () => root),
      Effect.provideService(CIInternal.WorkflowModule, () => workflowPath),
      Effect.provideService(CIInternal.ChangedVariable, changedVariables(workflowPath)),
      Effect.provideService(CIInternal.ApprovalReplay, CIInternal.localApprovalReplay(root, workflowPath)),
      Effect.provideService(CIInternal.VitePlusAvailable, workspace => workspace.kind === "local" && vitePlusAvailable(workspace.cwd)),
      Effect.provideService(MinimumLogLevel, invocation.verbose >= 2 ? "Debug" : invocation.verbose === 1 ? "Info" : "Warn"),
      Effect.provideService(CurrentLoggers, stepLogger(log => format === "json" ? logs.push(log) : printStepLog(log))),
    )).pipe(CI.provide(...CIInternal.notifiersOf(workflow)))
    // Told of no event, a plan shows them all: one for each of the workflow's handlers.
    const graph = format === "mermaid" || format === "dot"
    const routes = invocation.command === "plan" && !onHost && !overrides.event && !eventGiven() ? CIInternal.routesOf(workflow) : []
    const every = graph || !routes.length ? [] : plannedEvents(routes, localCheckout(root))
    if (graph && routes.length) console.error("effect-ci: this is the plan of a push to your branch. For another event: EFFECT_CI_EVENT=merge_group ci plan")
    const plans: Array<EventPlan> = []
    const result = await (async () => {
      const once = (event?: CI.Event) => Effect.runPromise(CI.run(localWorkflow, {
          ...configured,
          ...(event ? { event, output: "silent" as const } : {}),
          onEvent: (event) => {
            if (event.type === "workflow.plan") failedPlan = event.plan
            followed?.event(event)
            if (event.type === "step.status" && event.stepId === only) ownFailure = event.status === "failed"
            if (event.type === "approval.requested") asked.set(event.stepId, event.approval)
            return configured.onEvent?.(event)
          },
          onAttempt: (attempt) => { ended = attempt; return configured.onAttempt?.(attempt) },
          // A rollback run by its id is a workflow of its own.
          ...(rerun ? { rerun: { ...rerun, previous: { ...rerun.previous, workflowId: workflow.id } } } : {}),
          mode: invocation.command === "plan" ? "plan" : "execute",
          ...(invocation.force ? { force: true } : {}),
          log: invocation.log,
          ...(format === "json" || format === "mermaid" || format === "dot"
            ? { output: "silent" as const }
            : configured.output && !event
            ? { output: configured.output }
            : {}),
        }).pipe(Effect.tapCause((cause) => Effect.sync(() => { crashed = Cause.hasDies(cause) || !Cause.hasFails(cause) })), Effect.provideService(CIInternal.ReadStepsAhead, stepsAhead(workflowPath, invocation.targets)), Effect.provideService(CIInternal.PrintsPlan, !followed || onHost), Effect.provideService(CIInternal.MachineProfile, machineProfile), Effect.provideService(CIInternal.ChecksAsked, failedChecks()), Effect.provideService(CIInternal.Brought, brought), Effect.provideService(CIInternal.StepsNeeded, { ids: invocation.needs, failed: () => { neededFailure = true } })))
      try {
        if (!every.length) {
          const done = await once()
          if (invocation.command === "run" && onHost && ended) keepReturned(root, ended)
          return done
        }
        const errors: Array<unknown> = []
        for (const each of every) plans.push({ ...each, ...await once(each.event).then(({ plan }) => ({ plan: runsFor(plan, each.event) }), (error: unknown) => {
          errors.push(error)
          const { code, message } = classifyFailure(error)
          return { error: { code, message } }
        }) })
        // Nothing to do with any event: the one error, as it is.
        if (errors.length === every.length && new Set(plans.map(each => "error" in each && each.error.message)).size === 1) throw errors[0]
        return undefined
      } catch (error) {
        if (ended && error instanceof CI.ApprovalError && hostedApprovals.has(error)) {
          keepPassedSteps(root, ended)
          const undo = rollbacksOf(ended.plan)
          if (undo.length) process.stderr.write(`${CIInternal.approvalUndoMarker}${JSON.stringify(undo)}\n`)
        }
        throw error
      } finally {
        try { await isolate.dispose() } finally { await configured.dispose?.() }
      }
    })()

    if (!result) {
      const shown = eachOnce(plans), ok = !shown.some(each => "error" in each && !each.example)
      if (format === "json") {
        const { planGraph } = await import("./plan.ts")
        printJson({ schemaVersion: 1, ok, command: "plan", ...(invocation.target ? { target: invocation.target } : {}), workflow: workflow.id,
          plans: shown.map(({ title, event, ...each }) => ({ title, event: event._tag,
            ...("error" in each ? { error: each.error, ...(each.example ? { needsRealEvent: true } : {}) } : each.sameAs ? { sameAs: each.sameAs } : { plan: each.plan, graph: planGraph(each.plan) }) })),
          ...(logs.length ? { logs } : {}) })
      } else console.log(`\n${formatPlans(workflow.id, configured.env ?? "development", shown)}`)
      return ok ? ExitCode.success : ExitCode.workflowFailure
    }

    // A `CI.on` workflow with no handler for this event passes with an empty plan: say so.
    const event = configured.event
    const unhandled = event && CIInternal.workflowRoutes.has(workflow) && !CIInternal.routesOf(workflow).includes(event._tag)
      ? event.raw.name ?? "push" : undefined
    const run = unhandled ? undefined : waterfall(true)

    if (format === "json") {
      printJson({
        schemaVersion: invocation.command === "run" ? 2 : 1,
        ok: true,
        command: invocation.command,
        ...(unhandled ? { nothingRan: { event: unhandled, handled: CIInternal.routesOf(workflow) } } : {}),
        ...(invocation.target ? { target: invocation.target } : {}),
        ...(invocation.targets.length > 1 ? { targets: invocation.targets } : {}),
        workflow: workflow.id,
        ...(invocation.command === "plan" ? { plan: result.plan, graph: (await import("./plan.ts")).planGraph(result.plan) } : run ? runJson(run) : { steps: [] }),
        ...(logs.length ? { logs } : {}),
        ...(run && !onHost ? { more: `ci profile ${run.id} --format=json` } : {}),
      })
    } else if (format === "mermaid") {
      console.log((await import("./plan.ts")).formatPlanMermaid(result.plan))
    } else if (format === "dot") {
      console.log((await import("./plan.ts")).formatPlanDot(result.plan))
    } else if (unhandled) {
      console.log(`${invocation.command === "plan" ? "Nothing to run" : "Nothing ran"}: no workflow handles ${unhandled}.`)
    }

    return ExitCode.success
  } catch (error) {
    const run = waterfall(false, error instanceof CI.ApprovalError && error.decision === "unavailable" ? error.stepId : undefined)
    const failure = classifyFailure(error)
    const question = error instanceof CI.ApprovalError ? asked.get(error.stepId) : undefined
    const details = question && failure.details && typeof failure.details === "object"
      ? { ...failure.details, approval: approvalDetails(error as CI.ApprovalError, question) }
      : failure.details

    if (format === "json") {
      printJson({
        schemaVersion: args.includes("run") ? 2 : 1,
        ok: false,
        ...(run ? { command: "run" } : {}),
        error: {
          code: failure.code,
          message: failure.message,
          ...(details === undefined ? {} : { details }),
        },
        ...(failedPlan ? { workflow: failedPlan.workflowId, ...(run ? runJson(run) : { plan: failedPlan }) } : {}),
        ...(logs.length ? { logs } : {}),
        ...(run && !CIInternal.onHost() ? { more: `ci profile ${run.id} --format=json` } : {}),
        ...(CIInternal.onHost() ? {} : { feedback: feedbackHint }),
      })
    } else if (!(error instanceof CI.ApprovalError && hostedApprovals.has(error))) {
      console.error(`Error [${failure.code}]: ${failure.message}`)
      if (!CIInternal.onHost()) console.error(feedbackHint)
    }

    if (failure.exitCode !== ExitCode.workflowFailure) return failure.exitCode
    return neededFailure ? ExitCode.neededFailure : !only || crashed ? failure.exitCode : ownFailure ? ExitCode.ownFailure : ExitCode.prerequisiteFailure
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
  let restoreEnvironment: (() => void) | undefined
  try {
    if (args[0] === "--version" || args[0] === "version") {
      // -v names which CLI runs (see local-cli.ts); the version is always this CLI's.
      const flags = args.slice(1).filter(arg => arg !== "--verbose" && !/^-v+$/.test(arg))
      if (flags.includes("--agent")) format = "json"
      const requested = flags.find(arg => arg.startsWith("--format="))?.slice("--format=".length)
      if (requested === "text" || requested === "json") format = requested
      if (flags.some(arg => arg !== "--agent" && arg !== "--format=text" && arg !== "--format=json"))
        throw new CliFailure("CI_USAGE_ERROR", ExitCode.usage, "Use ci --version [--format=text|json]")
      const version = cliVersion()
      if (!version) throw new CliFailure("CI_VERSION_UNKNOWN", ExitCode.workflowFailure, "Cannot find the effect-ci package.json")
      if (format === "json") printJson({ schemaVersion: 1, ok: true, command: "version", version })
      else console.log(version)
      return
    }
    for (const [key, value] of Object.entries(projectEnvironment(cwd))) {
      if (process.env[key] === undefined) process.env[key] = value
    }
    const command = args.find((argument, index) => !argument.startsWith("-") && args[index - 1] !== "--env-file")
    if (!["push", "merge", "approve", "reject", "profile", "doctor", "oidc", "login", "setup", "secrets", "connect", "ssh", "teardown", "feedback"].includes(command ?? "")) {
      const requested = args.find(arg => arg.startsWith("--format="))?.slice("--format=".length)
      if (requested === "text" || requested === "json") format = requested
      rejectEnvFile(args)
    }
    const remaining: string[] = []
    for (let index = 0; index < args.length; index++) {
      const argument = args[index]!
      // What follows is another command's, with its own options.
      if (argument === "--") { remaining.push(...args.slice(index)); break }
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
    if (args[0] === "profile") {
      const requested = args.find(arg => arg.startsWith("--format="))?.slice("--format=".length)
      if (requested === "text" || requested === "json") format = requested
      await runProfile(args.slice(1), cwd, format === "json" ? "json" : "text")
      return
    }
    if (args[0] === "merge") {
      const requested = args.find(arg => arg.startsWith("--format="))?.slice("--format=".length)
      if (requested === "text" || requested === "json") format = requested
      await runMerge(args.slice(1), cwd, format === "json" ? "json" : "text")
      return
    }
    if (args[0] === "approve" || args[0] === "reject") {
      const requested = args.find(arg => arg.startsWith("--format="))?.slice("--format=".length)
      if (requested === "text" || requested === "json") format = requested
      await runAnswer(args[0], args.slice(1), cwd, format === "json" ? "json" : "text")
      return
    }
    if (args[0] === "login") {
      await runLogin(args.slice(1), { link: origin => linkProject(cwd, origin) })
      return
    }
    if (args[0] === "setup") {
      const { packagedSource, runInfrastructure } = await import("./infrastructure.ts")
      const requested = args.find(arg => arg.startsWith("--format="))?.slice("--format=".length)
      if (requested === "text" || requested === "json") format = requested
      await runInfrastructure(args.slice(1), { source: packagedSource(), format: format === "json" ? "json" : "text" })
      return
    }
    if (args[0] === "secrets") {
      const requested = args.find(arg => arg.startsWith("--format="))?.slice("--format=".length)
      if (requested === "text" || requested === "json") format = requested
      await (await import("./secrets.ts")).runSecrets(args.slice(1), format === "json" ? "json" : "text")
      return
    }
    if (args[0] === "connect") {
      const requested = args.find(arg => arg.startsWith("--format="))?.slice("--format=".length)
      if (requested === "text" || requested === "json") format = requested
      await (await import("./connect.ts")).runConnect(args.slice(1), format === "json" ? "json" : "text")
      return
    }
    if (args[0] === "feedback") {
      const requested = args.find(arg => arg.startsWith("--format="))?.slice("--format=".length)
      if (requested === "text" || requested === "json") format = requested
      const agent = "agent" in agentEnvironment ? agentEnvironment.agent?.name : undefined
      await (await import("./feedback.ts")).runFeedback(args.slice(1), format === "json" ? "json" : "text", agent ? { agent } : {})
      return
    }
    if (args[0] === "ssh") {
      await runSsh(args.slice(1), cwd, value => { format = value })
      return
    }
    if (args[0] === "teardown") {
      const { packagedSource, runTeardown } = await import("./infrastructure.ts")
      const requested = args.find(arg => arg.startsWith("--format="))?.slice("--format=".length)
      if (requested === "text" || requested === "json") format = requested
      await runTeardown(args.slice(1), { source: packagedSource(), format: format === "json" ? "json" : "text" })
      return
    }
    if (args[0] === "oidc") {
      await runOidc(args.slice(1), cwd, projectHost(cwd))
      return
    }
    const explicit = args.some((arg) => arg === "--workflow" || arg.startsWith("--workflow=") || looksLikeWorkflowPath(arg))
    // Readiness must not import project modules.
    if (!explicit) {
      const invocation = parseInvocation(args, value => { format = value })
      if (invocation.command === "doctor") {
        process.exitCode = await main({ workflow: CI.workflow("hosted", function* () {}) }, args,
          resolve(cwd, ".agents/ci.ts"))
        return
      }
      if (!invocation.help && invocation.command === "run" && !invocation.targets.length && invocation.step === undefined) {
        const path = findWorkflow(cwd)
        if (!path || (basename(path).startsWith("ci.") && readFileSync(path, "utf8").trim() === "")) {
          requireTarget(invocation.targets)
        }
      }
    } else if (args[0] === "doctor") {
      throw new CliFailure("CI_USAGE_ERROR", ExitCode.usage, "doctor checks the current project's host configuration; do not pass a workflow path")
    }
    if (!explicit && !findWorkflow(cwd)) {
      const invocation = parseInvocation(args, value => { format = value })
      if (invocation.command === "run" || CIInternal.onHost()) restoreEnvironment = CIInternal.hideVariables(realpathSync(cwd), line => console.error(`effect-ci: ${line}`))
      let program: Program
      try { program = inferJavaScriptProgram(resolve(cwd), invocation) }
      catch (error) {
        if (invocation.help && error instanceof CliFailure &&
            ["CI_ZERO_CONFIG_UNSUPPORTED", "CI_ZERO_CONFIG_NO_TASKS"].includes(error.code)) {
          console.log(help("no workflow selected"))
          process.exitCode = ExitCode.success
          return
        }
        throw error
      }
      process.exitCode = await main(program, args, resolve(cwd, ".agents/ci.ts"))
      return
    }
    restoreEnvironment = CIInternal.hideVariables(realpathSync(projectRoot(extractWorkflow(args, cwd).path)), line => console.error(`effect-ci: ${line}`))
    const loaded = await loadProgram(args, cwd)
    process.exitCode = await main(loaded.program, loaded.args, loaded.path)
  } catch (error) {
    const failure = classifyFailure(error)
    if (format === "json") {
      const result = error instanceof CliFailure ? error.result : undefined
      printJson({ schemaVersion: result ? 2 : 1, ok: false, ...result, error: {
        code: failure.code, message: failure.message,
        ...(failure.details === undefined ? {} : { details: failure.details }),
      }, ...(CIInternal.onHost() ? {} : { feedback: feedbackHint }) })
    } else {
      console.error(`Error [${failure.code}]: ${failure.message}`)
      // A push whose run also waits for a person: how to go on comes last.
      if (Array.isArray(failure.result?.last)) console.error(failure.result.last.join("\n"))
      if (!CIInternal.onHost()) console.error(feedbackHint)
    }
    process.exitCode = failure.exitCode
  } finally {
    restoreEnvironment?.()
  }
}
