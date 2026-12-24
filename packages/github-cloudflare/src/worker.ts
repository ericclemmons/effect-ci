import * as CIInternal from "@effect-ci/ci/internal"
import * as GitHub from "@effect-ci/github"
import * as Schema from "effect/Schema"
import { slackInteraction, type SlackApprovalEnvironment } from "./slack-interactions.ts"

export interface GitHubWorkflowParameters {
  readonly trigger: "github"
  readonly deliveryId: string
  readonly installationId: number
  readonly repository: string
  readonly repositoryName: string
  readonly ref?: string
  readonly revision: string
  readonly summaryCheckId: number
  /** Trusted host-selected dashboard link, never copied from webhook content. */
  readonly detailsUrl?: string
  /** Trusted host-selected project directory, never copied from webhook content. */
  readonly project?: RemoteProject
}

export interface RemoteProject {
  readonly root: string
  readonly workflow?: string
}

/** One extra, independent run for the same signed check suite. */
export interface GitHubAdditionalRun {
  /** Stable suffix; the instance is `additionalRunId(deliveryId, key)`. */
  readonly key: string
  readonly workflow: Workflow<WorkflowParameters>
  /** Initial check name. The reporter renames it to `Cloudflare / <workflow id>` when started. */
  readonly checkName: string
  readonly project?: RemoteProject
  readonly detailsUrl?: string
}

export const additionalRunId = (deliveryId: string, key: string): string => `${deliveryId}-${key}`

const relativeProjectPath = (value: unknown): value is string => typeof value === "string" &&
  value.length <= 1024 && /^[a-zA-Z0-9_@./-]+$/.test(value) &&
  value.split("/").every(part => part !== "" && part !== "." && part !== "..")

const validProject = (project: unknown): project is RemoteProject => {
  if (!project || typeof project !== "object" || Array.isArray(project)) return false
  const selected = project as Record<string, unknown>
  return (selected.root === "." || relativeProjectPath(selected.root)) &&
    (selected.workflow === undefined || selected.workflow === "." || relativeProjectPath(selected.workflow))
}

export interface RemoteWorkflowParameters {
  readonly trigger: "remote"
  readonly repository: string
  readonly ref?: string
  readonly revision: string
  readonly target?: string
  readonly targets?: ReadonlyArray<string>
  /** An explicit host-enrolled compute rerun, never an implicit retry. */
  readonly rerunFrom?: string
  /** The caller's `-v` (1) or `-vv` (2), for hosts that run the project's CLI. */
  readonly verbose?: 1 | 2
  /** The caller's `--force`, for hosts that run the project's CLI. */
  readonly force?: true
  /** Set only by the host when a repository's `export const schedule` fires: the run is a `Schedule` event. */
  readonly schedule?: { readonly cron: string; readonly scheduledTime: number }
  /** Set only by the host for a commit waiting in `base`'s merge queue: the run is a `MergeQueue` event. */
  readonly queue?: { readonly base: string }
  /** Set only by the host: the checks (kept-plan.ts `askedKey`) that no earlier pass answered when the push asked, `at` that time.
   * `ahead`: the steps whose Containers that push starts. `dependencies`: the project's image it chose for them. */
  readonly mustRun?: { readonly at: number; readonly checks: ReadonlyArray<string>; readonly ahead?: ReadonlyArray<string>; readonly dependencies?: object }
  /**
   * Set only by the host's events endpoint (event-ingest.ts): an event that is not a push, such as
   * `flag_changed`, with its payload. The run has no `ref`: it never runs as a branch.
   */
  readonly event?: { readonly type: string; readonly payload: unknown }
}

export type WorkflowParameters = GitHubWorkflowParameters | RemoteWorkflowParameters

export interface WorkerEnvironment extends SlackApprovalEnvironment {
  /** Explicit cross-Worker binding; same-Worker requests use `ctx.exports`. */
  readonly EFFECT_CI?: Workflow<WorkflowParameters>
  readonly EFFECT_CI_API_TOKEN?: string
  readonly EFFECT_CI_DETAILS_URL?: string
  /** The host's own page of a run, when it has one: links go there instead of to `EFFECT_CI_DETAILS_URL`. */
  readonly EFFECT_CI_RUN_URL?: string
  readonly EFFECT_CI_PUBLIC_URL?: string
  /** The host's release. A question is closed once another one runs here. */
  readonly EFFECT_CI_CLI_VERSION?: string
  readonly DISCORD_WEBHOOK_URL?: string
  readonly SLACK_WEBHOOK_URL?: string
  readonly SLACK_BOT_TOKEN?: string
  readonly SLACK_CHANNEL_ID?: string
  readonly GITHUB_APP_ID: string
  readonly GITHUB_PRIVATE_KEY: string
  readonly GITHUB_WEBHOOK_SECRET: string
}

export interface GitHubClient {
  readonly createInstallationToken: typeof GitHub.createInstallationToken
  readonly createCheck: typeof GitHub.createCheck
  readonly updateCheck: typeof GitHub.updateCheck
}

export interface WorkerOptions {
  /** Host-owned mount point; keeps dispatch/status/events on the selected workflow. */
  readonly routePrefix?: string
  /** Optional trusted host enrollment, checked after authentication and before creation. */
  readonly remoteRunAllowed?: (input: RemoteRunRequest) => boolean
  /** Explicit host opt-in; selected goals must be consumed by its workflow factory. */
  readonly remoteTargets?: ReadonlyArray<string>
  /** Discover selected goals inside the isolated project CLI, never in the host. */
  readonly remoteTargetDiscovery?: "project"
  /** The terminal status contains public execution evidence for the CLI. */
  readonly remoteResult?: boolean
  readonly remoteRerun?: boolean
  /** Authenticated read-only projection. Return public observations, never
   * private attempt outputs, provider capabilities, keys or project code. */
  readonly executionHistory?: (input: { readonly revision: string; readonly after?: string },
    environment: WorkerEnvironment, context: ExecutionContext | undefined) => Promise<unknown>
  /** Declaration only; the trusted host must independently enforce each method. */
  readonly remoteAuthentication?: ReadonlyArray<"api-token" | "cloudflare-access-identity" | "github-oidc" | "hosted-workload">
  readonly github?: GitHubClient
  /** Explicit signed-push enrollment. Unlike check suites, undefined declines
   * the event: raw pushes never fall through to a default workflow. */
  readonly githubPushRun?: (identity: Omit<GitHubWorkflowParameters, "summaryCheckId" | "detailsUrl">, environment: WorkerEnvironment, context: ExecutionContext | undefined) =>
    { readonly workflow: Workflow<WorkflowParameters>; readonly detailsUrl?: string } | false | undefined
  /** Trusted routing AFTER signature/App validation. False declines the event;
   * undefined keeps the default workflow for hosts without explicit enrollment. */
  readonly githubRun?: (identity: Omit<GitHubWorkflowParameters, "summaryCheckId" | "detailsUrl">, environment: WorkerEnvironment, context: ExecutionContext | undefined) =>
    { readonly workflow: Workflow<WorkflowParameters>; readonly detailsUrl?: string } | false | undefined
  /** Additional host-enrolled runs for each signed check suite, independent of
   * `githubRun`. Each gets its own summary check and Workflow instance. A
   * selection, check or start failure is isolated to that run; the primary
   * run's dispatch and response are unchanged. */
  readonly githubCheckSuiteRuns?: (identity: Omit<GitHubWorkflowParameters, "summaryCheckId" | "detailsUrl">, environment: WorkerEnvironment, context: ExecutionContext | undefined) =>
    ReadonlyArray<GitHubAdditionalRun>
  readonly workflow?: (
    environment: WorkerEnvironment,
    context: ExecutionContext | undefined,
  ) => Workflow<WorkflowParameters>
}

const HistoryRevision = Schema.String.check(Schema.isLowercased(), Schema.isBetweenLength(40, 40)).pipe(
  Schema.decodeTo(Schema.Uint8ArrayFromHex.check(Schema.isBetweenLength(20, 20))),
)
const HistoryCursor = Schema.String.check(Schema.isLowercased(), Schema.isBetweenLength(64, 64)).pipe(
  Schema.decodeTo(Schema.Uint8ArrayFromHex.check(Schema.isBetweenLength(32, 32))),
)
const HistoryQuery = Schema.Struct({ revision: HistoryRevision, after: Schema.optionalKey(HistoryCursor) })

export interface RemoteRunRequest {
  readonly repository: string
  readonly revision: string
  readonly ref?: string
  readonly target?: string
  readonly targets?: ReadonlyArray<string>
  readonly rerunFrom?: string
  readonly verbose?: 1 | 2
  readonly force?: true
}

const selectedTargets = (input: { readonly target?: unknown; readonly targets?: unknown }): ReadonlyArray<string> | undefined => {
  if (input.target === undefined && input.targets === undefined) return undefined
  if (input.target !== undefined && input.targets !== undefined) throw Error("Invalid remote goals")
  const values = input.targets === undefined ? [input.target] : input.targets
  if (!Array.isArray(values) || values.length < 1 || values.length > 16 ||
      values.some(value => typeof value !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9:._-]{0,63}$/.test(value)) ||
      new Set(values).size !== values.length) throw Error("Invalid remote goals")
  return Object.freeze([...values])
}

const defaultGitHubClient: GitHubClient = {
  createInstallationToken: GitHub.createInstallationToken,
  createCheck: GitHub.createCheck,
  updateCheck: GitHub.updateCheck,
}

const credentials = (environment: WorkerEnvironment): GitHub.GitHubAppCredentials => ({
  appId: environment.GITHUB_APP_ID,
  privateKey: environment.GITHUB_PRIVATE_KEY,
})

export const detailsUrl = (template: string | undefined, instanceId: string) =>
  template?.replaceAll("{id}", encodeURIComponent(instanceId))

/** Where a person sees a run: the host's own page, else Cloudflare's dashboard. */
export const runPageUrl = (environment: Pick<WorkerEnvironment, "EFFECT_CI_RUN_URL" | "EFFECT_CI_DETAILS_URL">, instanceId: string) =>
  detailsUrl(environment.EFFECT_CI_RUN_URL || environment.EFFECT_CI_DETAILS_URL, instanceId)

const hex = (value: ArrayBuffer): string => Array.from(new Uint8Array(value))
  .map((byte) => byte.toString(16).padStart(2, "0"))
  .join("")

/** The Workflow event that answers this request and no other of its run: `approve-<step>-<hash>`, as people read it on
 * the run's page in Cloudflare's dashboard. Other runs use the same type; an event goes to one run. The hash tells "deploy web" from "deploy-web", and one step's questions apart.
 * Workflows allows only letters, digits, - and _ in an event's type, and at most 100 of them. */
export const approvalEventType = async (requestId: string): Promise<string> => {
  // `<workflow>:<step>:<id or position>`, or `<workflow>:<id or position>` when the workflow itself asks.
  const asked = requestId.replace(/:\d+$/, "").replace(/^[^:]*:/, "").replace(/^(.+):\1(?: .*)?$/, "$1")
  const readable = asked.replace(/[^A-Za-z0-9]+/g, "-").slice(0, 80).replace(/^-|-$/g, "")
  const hash = hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(requestId))).slice(0, 8)
  return ["approve", ...(readable ? [readable] : []), hash].join("-")
}

/** What an approval's event says. Its type already says what it approves, so sent with nothing in it, it is a yes; `"no"`
 * is a no. Anything else is no answer, and never a yes. `actor` is what the sender wrote: a label, not proof. */
export const approvalAnswer = (payload: unknown): { readonly decision: "approved" | "rejected"; readonly actor: string } | undefined => {
  const record = payload && typeof payload === "object" && !Array.isArray(payload) ? payload as Record<string, unknown> : undefined
  const said = record ? Object.keys(record).length ? record.decision : "" : payload ?? ""
  if (typeof said !== "string") return undefined
  const word = said.trim().toLowerCase()
  if (record && !word && Object.keys(record).length) return undefined
  const decision = ["", "yes", "approved"].includes(word) ? "approved" : ["no", "rejected"].includes(word) ? "rejected" : undefined
  if (!decision) return undefined
  const actor = typeof record?.actor === "string" ? record.actor.replace(/[\p{C}\p{Z}]+/gu, " ").trim().slice(0, 100) : ""
  // The dashboard and `cf` send the same: who it was, neither says.
  return { decision, actor: actor || "someone signed in to Cloudflare" }
}

export const approvalToken = async (
  secret: string,
  instanceId: string,
  requestId: string,
): Promise<string> => {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  )
  const signature = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(`${instanceId}:${requestId}`),
  )

  return hex(signature)
}

const existingInstance = async (
  workflow: Workflow<WorkflowParameters>,
  id: string,
): Promise<boolean> => {
  try {
    const instance = await workflow.get(id)
    await instance.status()

    return true
  } catch {
    return false
  }
}

const isAuthorized = (request: Request, environment: WorkerEnvironment): boolean => {
  const token = environment.EFFECT_CI_API_TOKEN

  return token !== undefined && request.headers.get("authorization") === `Bearer ${token}`
}

const isApprovalAuthorized = async (
  request: Request,
  environment: WorkerEnvironment,
  instanceId: string,
  requestId: string,
): Promise<boolean> => {
  if (isAuthorized(request, environment)) return true
  if (!environment.EFFECT_CI_API_TOKEN) return false

  const supplied = new URL(request.url).searchParams.get("token")
  if (!supplied) return false

  const expected = await approvalToken(
    environment.EFFECT_CI_API_TOKEN,
    instanceId,
    requestId,
  )

  if (supplied.length !== expected.length) return false

  let difference = 0

  for (let index = 0; index < supplied.length; index++) {
    difference |= supplied.charCodeAt(index) ^ expected.charCodeAt(index)
  }

  return difference === 0
}

const readRemoteRun = async (request: Request): Promise<(RemoteRunRequest & { readonly project?: RemoteProject }) | undefined> => {
  let value: unknown

  try {
    value = await request.json()
  } catch {
    return undefined
  }

  if (!value || typeof value !== "object") return undefined

  const record = value as Record<string, unknown>

  if (typeof record.repository !== "string" || typeof record.revision !== "string") {
    return undefined
  }

  if (record.ref !== undefined && typeof record.ref !== "string") return undefined
  if (record.target !== undefined && typeof record.target !== "string") return undefined
  let project: RemoteProject | undefined
  if (record.project !== undefined) {
    if (!validProject(record.project)) return undefined
    const selected = record.project
    project = { root: selected.root,
      ...(selected.workflow === undefined ? {} : { workflow: selected.workflow as string }) }
  }
  let selection: ReadonlyArray<string> | undefined
  try { selection = selectedTargets(record) } catch { return undefined }
  if (record.rerunFrom !== undefined && !Schema.is(Schema.String.check(Schema.isUUID(undefined)))(record.rerunFrom)) return undefined
  if (record.verbose !== undefined && record.verbose !== 1 && record.verbose !== 2) return undefined
  if (record.force !== undefined && record.force !== true) return undefined

  return {
    repository: record.repository,
    revision: record.revision,
    ...(project ? { project } : {}),
    ...(record.ref ? { ref: record.ref } : {}),
    ...(record.target ? { target: record.target } : {}),
    ...(record.targets === undefined ? {} : { targets: selection! }),
    ...(record.rerunFrom === undefined ? {} : { rerunFrom: record.rerunFrom as string }),
    ...(record.verbose === undefined ? {} : { verbose: record.verbose }),
    ...(record.force === undefined ? {} : { force: true as const }),
  }
}

const remoteRun = async (
  request: Request,
  environment: WorkerEnvironment,
  workflow: Workflow<WorkflowParameters>,
  options: Pick<WorkerOptions, "routePrefix" | "remoteRunAllowed" | "remoteTargets" | "remoteTargetDiscovery" | "remoteResult" | "remoteRerun"> = {},
): Promise<Response> => {
  if (!isAuthorized(request, environment)) {
    return new Response("Unauthorized", { status: 401 })
  }

  const input = await readRemoteRun(request)

  if (!input) return new Response("Invalid remote run", { status: 400 })
  if (input.project && options.remoteTargetDiscovery !== "project")
    return new Response("Remote project selection is not enrolled", { status: 403 })
  if (input.rerunFrom !== undefined && (!options.remoteRerun || !input.target && !input.targets))
    return new Response("Compute rerun is not enrolled", { status: 403 })
  const selection = selectedTargets(input)
  if (selection && options.remoteTargetDiscovery !== "project" &&
      (!options.remoteTargets || selection.some(target => !options.remoteTargets!.includes(target)))) {
    return new Response("Remote goals are not enrolled", { status: 403 })
  }
  if (options.remoteRunAllowed && !options.remoteRunAllowed(input)) {
    return new Response("Remote workflow is not enrolled for these inputs", { status: 403 })
  }

  const instanceId = crypto.randomUUID()
  await workflow.create({
    id: instanceId,
    params: { trigger: "remote", ...input },
  })

  const origin = new URL(request.url).origin + (options.routePrefix ?? "")

  return Response.json({
    instanceId,
    eventsUrl: `${origin}/runs/${encodeURIComponent(instanceId)}/events`,
    statusUrl: `${origin}/runs/${encodeURIComponent(instanceId)}`,
    ...(options.remoteResult ? { resultAvailable: true } : {}),
  }, { status: 202 })
}

/** The Workflow instance, or undefined when no run has this ID (the binding throws `instance.not_found`). */
const runInstance = async (workflow: Workflow<WorkflowParameters>, instanceId: string) => {
  try {
    return await workflow.get(instanceId)
  } catch (error) {
    if (/not.?found/i.test(String(error))) return undefined
    throw error
  }
}

const noSuchRun = () => new Response("No such run\n", { status: 404 })

/** The last step of a run with a coordinator, passed or not: its end follows at once, or the same run again in the project's own image. */
export const lastStep = "supersede:end"

const streamEvents = async (
  request: Request,
  environment: WorkerEnvironment,
  workflow: Workflow<WorkflowParameters>,
  instanceId: string,
): Promise<Response> => {
  if (!isAuthorized(request, environment)) {
    return new Response("Unauthorized", { status: 401 })
  }

  const cursorValue = new URL(request.url).searchParams.get("cursor")
  const cursor = cursorValue === null ? undefined : Number.parseInt(cursorValue, 10)
  const instance = await runInstance(workflow, instanceId)
  if (!instance) return noSuchRun()
  const subscription = await instance.subscribe(
    cursor === undefined || Number.isNaN(cursor) ? undefined : { cursor },
  )
  const encoder = new TextEncoder()
  // Cloudflare can hand out a run's last event minutes after its end. So once after its last news, the run's status is asked:
  // when it's over, the stream says so itself, at the time of that news. A stream with no news yet has no such time, and says nothing.
  // After the run's last step that's asked sooner, and once more if the run isn't over by then.
  let next: ReturnType<typeof subscription.next> | undefined, last: WorkflowInstanceEvent | undefined, quiet: number | undefined, end: object | undefined, steps: "going" | "over" = "going"
  const soon = 400
  const ended = async (): Promise<object | undefined> => {
    const { status, output, error } = await instance.status()
    const type = ({ complete: "workflow_completed", errored: "workflow_errored", terminated: "workflow_terminated" } as Record<string, string>)[status]
    return type ? { type, instanceId, ...(status === "complete" ? { output } : {}), ...(error ? { error } : {}) } : undefined
  }

  const body = new ReadableStream({
    async pull(controller) {
      try {
        const send = (event: object) => controller.enqueue(encoder.encode(`${JSON.stringify(event)}\n`))
        for (;;) {
          next ??= subscription.next()
          let timer: ReturnType<typeof setTimeout> | undefined
          const ms = quiet
          const event = ms === undefined ? await next : await Promise.race([next, new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), ms) })])
          clearTimeout(timer)
          if (!event && !end) {
            end = await ended().catch(() => undefined)
            // What the run said just before its end may still be on its way: not after its last step.
            quiet = end ? steps === "over" ? 0 : 1000 : ms === soon ? 2000 : undefined
            continue
          }
          next = undefined
          if (event && !event.done) {
            last = event.value
            send(last)
            // The run's own end.
            if (/^workflow_(completed|errored|terminated)$/.test(last.type)) break
            // A project with its own image has one before its checks run in that image, whose steps' names have a prefix.
            if (last.type.startsWith("step_")) steps = last.type === "step_completed" && `:${last.stepName}`.includes(`:${lastStep}-`) ? "over" : "going"
            quiet = steps === "over" ? soon : end ? 1000 : 2000
            return
          }
          if (end) send({ ...end, timestamp: last!.timestamp })
          break
        }
        controller.close()
        subscription[Symbol.dispose]()
      } catch (error) {
        controller.error(error)
        subscription[Symbol.dispose]()
      }
    },
    cancel() {
      subscription[Symbol.dispose]()
    },
  })

  return new Response(body, {
    headers: {
      "cache-control": "no-store",
      "content-type": "application/x-ndjson",
    },
  })
}

/** A run's events, until `enough` of them or until they go quiet. */
export const eventsSoFar = async (instance: WorkflowInstance, enough: (events: ReadonlyArray<WorkflowInstanceEvent>) => boolean = () => false): Promise<ReadonlyArray<WorkflowInstanceEvent>> => {
  using subscription = await instance.subscribe()
  const events: Array<WorkflowInstanceEvent> = []
  for (const until = Date.now() + 5000; Date.now() < until;) {
    let timer: ReturnType<typeof setTimeout> | undefined
    const next = await Promise.race([subscription.next(), new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), events.length ? 1000 : until - Date.now()) })])
    clearTimeout(timer)
    if (!next || next.done) break
    events.push(next.value)
    if (enough(events)) break
  }
  return events
}

/** Why no answer to this question counts any more: another release of the host asked it. */
const closed = async (instance: WorkflowInstance, requestId: string, release: string | undefined): Promise<string | undefined> => {
  if (release === undefined) return undefined
  const asked = (events: ReadonlyArray<WorkflowInstanceEvent>) => CIInternal.runQuestions(events).filter(question => question.requestId === requestId)
  const questions = asked(await eventsSoFar(instance, events => asked(events).some(question => question.answer || question.release === release)))
  return CIInternal.closedQuestions(questions, release).length ? CIInternal.hostUpdated : undefined
}

/** The answer that came before this one, sent at `sentAt`: Workflows takes both, and only the first counts. The run's events
 * say when its question was answered, and by whom; one that says nothing in time took nothing yet, and will take this one. */
const answeredBefore = async (instance: WorkflowInstance, requestId: string, mine: NonNullable<CIInternal.RunQuestion["answer"]>, sentAt: number): Promise<{ readonly answer?: CIInternal.RunQuestion["answer"] } | undefined> => {
  const question = (events: ReadonlyArray<WorkflowInstanceEvent>) => CIInternal.runQuestions(events).find(question => question.requestId === requestId)
  const { answeredAt, answer } = question(await eventsSoFar(instance, events => !!question(events)?.answer)) ?? {}
  // Its own end, give or take the difference between two clocks.
  const own = (answeredAt ?? sentAt) >= sentAt - 1000 && (!answer || answer.actor === mine.actor && answer.decision === mine.decision)
  return own ? undefined : { ...(answer ? { answer } : {}) }
}

const resolveApproval = async (
  request: Request,
  environment: WorkerEnvironment,
  workflow: Workflow<WorkflowParameters>,
  instanceId: string,
  requestId: string,
): Promise<Response> => {
  const url = new URL(request.url)

  if (request.headers.get("origin") !== url.origin) {
    return new Response("Invalid origin", { status: 403 })
  }

  // A form from the approval page, or JSON from an operator client (Access-authenticated).
  const decision = request.headers.get("content-type")?.split(";")[0]?.trim() === "application/json"
    ? await request.json().then((body) => (body as { decision?: unknown } | null)?.decision, () => undefined)
    : (await request.formData()).get("decision")

  if (decision !== "approved" && decision !== "rejected") {
    return new Response("Invalid decision", { status: 400 })
  }

  const instance = await runInstance(workflow, instanceId)
  if (!instance) return noSuchRun()
  // A late answer: approved elsewhere, rejected, or expired. Nothing waits for it any more.
  const { status } = await instance.status()
  if (status === "complete" || status === "errored" || status === "terminated") {
    return new Response(`This run already ended (${status}); the approval was not recorded.\n`, { status: 409 })
  }
  const why = await closed(instance, requestId, environment.EFFECT_CI_CLI_VERSION)
  if (why) return new Response(`${why}\n`, { status: 409 })
  // Always named: an answer with no name is one sent from the dashboard or with `cf` (approvalAnswer).
  const actor = request.headers.get("cf-access-authenticated-user-email") ?? "the host's API"
  const sentAt = Date.now()
  const sent = await instance.sendEvent({
    type: await approvalEventType(requestId),
    payload: {
      decision,
      actor,
    },
  }).then(() => undefined, (error: unknown) => String(error))
  if (sent !== undefined) return new Response(`Could not record the decision: ${sent}\n`, { status: 503 })

  const before = await answeredBefore(instance, requestId, { decision, actor }, sentAt).catch(() => undefined)
  if (before)
    return new Response(`${before.answer ? `${before.answer.actor} ${before.answer.decision} this before` : "Somebody answered this question before"}; this answer changed nothing.\n`, { status: 409 })

  return new Response(`Release ${decision}. You can close this tab.`, {
    headers: { "content-type": "text/plain; charset=utf-8" },
  })
}

const assertDetailsUrl = (value: string) => {
  const url = new URL(value)
  if (url.protocol !== "https:" || url.username || url.password) throw new Error("Invalid host workflow details URL")
}

const validAdditionalRuns = (runs: ReadonlyArray<GitHubAdditionalRun>): ReadonlyArray<GitHubAdditionalRun> => {
  // Each run is a separate instance, check and set of containers: keep the fan-out bounded.
  if (!Array.isArray(runs) || runs.length > 32) throw new Error("Invalid additional check-suite runs")
  const keys = new Set<string>()
  for (const run of runs) {
    // `${uuid}-${key}` stays within 64 characters and native instance ID syntax.
    if (!/^[a-z0-9][a-z0-9-]{0,26}$/.test(run.key) || keys.has(run.key) || !run.workflow ||
        typeof run.checkName !== "string" || !run.checkName.trim() || run.checkName.length > 128 ||
        /[\x00-\x1f\x7f]/.test(run.checkName) || (run.project !== undefined && !validProject(run.project)))
      throw new Error("Invalid additional check-suite run")
    keys.add(run.key)
  }
  return runs
}

export const worker = (options: WorkerOptions = {}) => {
  const prefix = options.routePrefix ?? ""
  if ((options.remoteTargetDiscovery !== undefined && options.remoteTargetDiscovery !== "project") ||
      (options.remoteTargetDiscovery && options.remoteTargets !== undefined)) {
    throw new Error("Choose fixed remote targets or project discovery")
  }
  const remoteTargets = options.remoteTargets === undefined ? Object.freeze([] as string[]) : selectedTargets({ targets: options.remoteTargets })!
  if (prefix !== "" && !/^\/[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*$/.test(prefix)) {
    throw new Error("Invalid workflow route prefix")
  }
  const github = options.github ?? defaultGitHubClient
  const getWorkflow = options.workflow ?? ((environment, context) => {
    const workflow = environment.EFFECT_CI ??
      (context?.exports as unknown as {
        readonly EffectCIWorkflow?: Workflow<WorkflowParameters>
      } | undefined)?.EffectCIWorkflow

    if (!workflow) throw new Error("EffectCIWorkflow is not exported or bound")

    return workflow
  })

  return ({
    async fetch(
      request: Request,
      environment: WorkerEnvironment,
      context?: ExecutionContext,
    ): Promise<Response> {
      const url = new URL(request.url)
      if (prefix && url.pathname !== prefix && !url.pathname.startsWith(`${prefix}/`)) {
        return new Response("Not found", { status: 404 })
      }
      const pathname = url.pathname.slice(prefix.length) || "/"
      if (request.method === "GET" && pathname === "/capabilities") {
        if (!isAuthorized(request, environment)) return new Response("Unauthorized", { status: 401 })
        return Response.json({ protocol: "effect-ci-remote-v1", targets: remoteTargets,
          ...(options.remoteTargetDiscovery ? { targetDiscovery: options.remoteTargetDiscovery } : {}),
          ...(options.remoteAuthentication ? { authentication: options.remoteAuthentication } : {}),
          ...(options.executionHistory ? { executionHistory: true } : {}),
          ...(options.remoteRerun ? { rerun: true } : {}),
        }, {
          headers: { "cache-control": "no-store" },
        })
      }
      if (request.method === "GET" && pathname === "/executions" && options.executionHistory) {
        if (!isAuthorized(request, environment)) return new Response("Unauthorized", { status: 401 })
        let input: typeof HistoryQuery.Encoded
        try {
          if (url.searchParams.getAll("revision").length !== 1 || url.searchParams.getAll("after").length > 1) throw Error()
          input = Schema.encodeSync(HistoryQuery)(Schema.decodeUnknownSync(HistoryQuery)({
            revision: url.searchParams.get("revision"),
            ...(url.searchParams.has("after") ? { after: url.searchParams.get("after") } : {}),
          }))
        } catch { return new Response("Invalid execution history request", { status: 400 }) }
        try {
          return Response.json(await options.executionHistory(input, environment, context), { headers: { "cache-control": "no-store" } })
        } catch { return new Response("Execution history unavailable", { status: 503 }) }
      }
      const workflow = getWorkflow(environment, context)

      if (request.method === "POST" && pathname === "/webhooks/slack") {
        return slackInteraction(request, environment, async (decision) => {
          const authorization = new URL(`${prefix}/runs/${encodeURIComponent(decision.instanceId)}/approvals/${encodeURIComponent(decision.requestId)}`, url.origin)
          authorization.searchParams.set("token", decision.token)
          if (!await isApprovalAuthorized(new Request(authorization), environment, decision.instanceId, decision.requestId)) return false
          const instance = await workflow.get(decision.instanceId)
          const status = await instance.status()
          if (status.status !== "running" && status.status !== "waiting") return false
          const why = await closed(instance, decision.requestId, environment.EFFECT_CI_CLI_VERSION)
          if (why) return why
          await instance.sendEvent({ type: await approvalEventType(decision.requestId), payload: { decision: decision.decision, actor: decision.actor } })

          return true
        })
      }

      if (request.method === "GET" && pathname === "/") {
        return Response.json({ service: "Effect CI", status: "ready" })
      }

      if (request.method === "POST" && pathname === "/runs") {
        return remoteRun(request, environment, workflow, { ...options, remoteTargets })
      }

      const eventRoute = pathname.match(/^\/runs\/([^/]+)\/events$/)

      if (request.method === "GET" && eventRoute) {
        return streamEvents(
          request,
          environment,
          workflow,
          decodeURIComponent(eventRoute[1]!),
        )
      }

      const statusRoute = pathname.match(/^\/runs\/([^/]+)$/)

      if (request.method === "GET" && statusRoute) {
        if (!isAuthorized(request, environment)) {
          return new Response("Unauthorized", { status: 401 })
        }

        const instance = await runInstance(workflow, decodeURIComponent(statusRoute[1]!))
        if (!instance) return noSuchRun()

        return Response.json(await instance.status())
      }

      const approvalRoute = pathname.match(/^\/runs\/([^/]+)\/approvals\/([^/]+)$/)

      if (approvalRoute) {
        const instanceId = decodeURIComponent(approvalRoute[1]!)
        const requestId = decodeURIComponent(approvalRoute[2]!)

        if (!await isApprovalAuthorized(
          request,
          environment,
          instanceId,
          requestId,
        )) {
          return new Response("Unauthorized", { status: 401 })
        }

        if (request.method === "GET") {
          const page = runPageUrl(environment, instanceId)

          return page ? new Response(null, { status: 302, headers: { location: page, "referrer-policy": "no-referrer", "cache-control": "no-store" } }) : new Response("Use the approval buttons in Slack. Workflow dashboard URL is not configured.", { status: 503 })
        }
        if (request.method === "POST") {
          return resolveApproval(
            request,
            environment,
            workflow,
            instanceId,
            requestId,
          )
        }
      }

      if (request.method !== "POST" || pathname !== "/webhooks/github") {
        return new Response("Not found", { status: 404 })
      }

      if (!environment.GITHUB_WEBHOOK_SECRET) {
        return new Response("GITHUB_WEBHOOK_SECRET is not configured", { status: 503 })
      }

      const body = await request.text()
      const valid = await GitHub.verifyWebhookSignature(
        environment.GITHUB_WEBHOOK_SECRET,
        body,
        request.headers.get("x-hub-signature-256"),
      )

      if (!valid) return new Response("Invalid signature", { status: 401 })

      let value: unknown

      try {
        value = JSON.parse(body)
      } catch {
        return new Response("Invalid JSON", { status: 400 })
      }

      const deliveryId = request.headers.get("x-github-delivery")

      if (!deliveryId) return new Response("Missing X-GitHub-Delivery", { status: 400 })

      const event = request.headers.get("x-github-event")
      let identity: Omit<GitHubWorkflowParameters, "summaryCheckId" | "detailsUrl">
      let selection: ReturnType<NonNullable<WorkerOptions["githubRun"]>>

      if (event === "check_suite") {
        const payload = GitHub.parseCheckSuiteWebhook(value)
        if (!payload) return Response.json({ accepted: false, reason: "ignored action" }, { status: 202 })

        // Signed deliveries can describe another installed App's check suite.
        // Signature authenticates GitHub, not ownership by this App.
        if (String(payload.check_suite.app.id) !== environment.GITHUB_APP_ID) {
          return Response.json({ accepted: false, reason: "foreign check suite" }, { status: 202 })
        }
        identity = Object.freeze({
          trigger: "github" as const, deliveryId, installationId: payload.installation.id,
          repository: payload.repository.clone_url, repositoryName: payload.repository.full_name,
          ...(payload.check_suite.head_branch ? { ref: `refs/heads/${payload.check_suite.head_branch}` } : {}),
          revision: payload.check_suite.head_sha,
        })
        selection = options.githubRun?.(identity, environment, context)
      } else if (event === "push" && options.githubPushRun) {
        const payload = GitHub.parsePushWebhook(value)
        if (!payload) return Response.json({ accepted: false, reason: "ignored action" }, { status: 202 })
        identity = Object.freeze({
          trigger: "github" as const, deliveryId, installationId: payload.installation.id,
          repository: payload.repository.clone_url, repositoryName: payload.repository.full_name,
          ref: payload.ref, revision: payload.after,
        })
        selection = options.githubPushRun(identity, environment, context)
      } else {
        return Response.json({ accepted: false, reason: "ignored event" }, { status: 202 })
      }

      // Select extra runs before the primary dispatch, but never let a host
      // selection bug decline or delay the primary run.
      let additional: ReadonlyArray<GitHubAdditionalRun> = []
      if (event === "check_suite" && options.githubCheckSuiteRuns) {
        try { additional = validAdditionalRuns(options.githubCheckSuiteRuns(identity, environment, context)) }
        catch { console.error("Additional check-suite run selection failed; primary dispatch continues") }
      }
      let installationToken: Promise<string> | undefined
      const token = () => installationToken ??= github.createInstallationToken(credentials(environment), identity.installationId)

      const primary = async (): Promise<Record<string, unknown>> => {
        if (selection === false || event === "push" && selection === undefined) {
          return { accepted: false, reason: "workflow not enrolled" }
        }
        const selectedWorkflow = selection?.workflow ?? workflow
        const checkDetailsUrl = selection?.detailsUrl ?? runPageUrl(environment, deliveryId)
        if (checkDetailsUrl) assertDetailsUrl(checkDetailsUrl)
        if (await existingInstance(selectedWorkflow, deliveryId)) {
          return { accepted: true, duplicate: true, instanceId: deliveryId }
        }

        const installation = await token()
        const check = await github.createCheck({
          token: installation,
          repository: identity.repositoryName,
          sha: identity.revision,
          name: "Effect CI / Cloudflare",
          title: "Effect CI is queued on Cloudflare",
          summary: "A native Cloudflare Workflow has been requested for this commit.",
          status: "queued",
          externalId: deliveryId,
          ...(checkDetailsUrl ? { detailsUrl: checkDetailsUrl } : {}),
        })

        try {
          await selectedWorkflow.create({
            id: deliveryId,
            params: {
              ...identity,
              ...(selection?.detailsUrl ? { detailsUrl: selection.detailsUrl } : {}),
              summaryCheckId: check.id,
            },
          })
        } catch (error) {
          await github.updateCheck({
            token: installation,
            repository: identity.repositoryName,
            checkId: check.id,
            title: "Effect CI failed to start on Cloudflare",
            summary: error instanceof Error ? error.message : String(error),
            conclusion: "failure",
          })
          throw error
        }

        return { accepted: true, instanceId: deliveryId }
      }

      const startAdditional = async (run: GitHubAdditionalRun) => {
        const instanceId = additionalRunId(deliveryId, run.key)
        if (await existingInstance(run.workflow, instanceId)) return { key: run.key, accepted: true, duplicate: true, instanceId }
        const checkDetailsUrl = run.detailsUrl ?? runPageUrl(environment, instanceId)
        if (checkDetailsUrl) assertDetailsUrl(checkDetailsUrl)
        const installation = await token()
        const check = await github.createCheck({
          token: installation, repository: identity.repositoryName, sha: identity.revision,
          name: run.checkName, title: `${run.key} is queued on Cloudflare`,
          summary: "A native Cloudflare Workflow has been requested for this commit.",
          status: "queued", externalId: instanceId,
          ...(checkDetailsUrl ? { detailsUrl: checkDetailsUrl } : {}),
        })
        try {
          await run.workflow.create({ id: instanceId, params: {
            ...identity,
            ...(run.project ? { project: run.project } : {}),
            ...(run.detailsUrl ? { detailsUrl: run.detailsUrl } : {}),
            summaryCheckId: check.id,
          } })
        } catch (error) {
          await github.updateCheck({ token: installation, repository: identity.repositoryName, checkId: check.id,
            title: `${run.key} failed to start on Cloudflare`,
            summary: "The native Cloudflare Workflow could not be created.", conclusion: "failure" })
          throw error
        }
        return { key: run.key, accepted: true, instanceId }
      }

      let primaryBody: Record<string, unknown>
      let results: ReadonlyArray<Record<string, unknown>> = []
      try {
        primaryBody = await primary()
      } finally {
        // Additional runs never replace the primary outcome: each failure stays on its own check.
        results = await Promise.all(additional.map(run => startAdditional(run).catch(() => {
          console.error(`Additional check-suite run ${run.key} failed to start`)
          return { key: run.key, accepted: false, reason: "failed to start" }
        })))
      }

      return Response.json(results.length ? { ...primaryBody, additional: results } : primaryBody, { status: 202 })
    },
  }) satisfies ExportedHandler<WorkerEnvironment>
}
