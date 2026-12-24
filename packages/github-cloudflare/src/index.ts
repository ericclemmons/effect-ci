import * as CI from "@effect-ci/ci"
import * as CIInternal from "@effect-ci/ci/internal"
import * as Cloudflare from "@effect-ci/cloudflare"
import * as GitHub from "@effect-ci/github"
import * as Effect from "effect/Effect"
import { hasNotificationChannels, sendNotification, type NotificationChannels, type NotificationResult } from "./notifications.ts"
import { RunCard, type SlackBlock } from "./run-card.ts"
import { sendApprovalMessage, type ApprovalMessage, type SentMessage } from "./approval-message.ts"
import { Notifications, notificationLayer, type NotificationProvider } from "./notification-service.ts"
import { NotificationDeliveryUnavailable } from "./notification-delivery.ts"
export { NotificationDeliveryUnavailable, deliverReviewPresentation } from "./notification-delivery.ts"
import {
  WorkflowEntrypoint,
  type WorkflowEvent,
  type WorkflowStep,
} from "cloudflare:workers"
import {
  approvalAnswer,
  approvalEventType,
  approvalToken,
  lastStep,
  runPageUrl,
  type GitHubWorkflowParameters,
  type WorkerEnvironment,
  type WorkflowParameters,
} from "./worker.ts"

class GitHubIntegrationError extends Error {
  readonly _tag = "GitHubIntegrationError"
  static from(cause: unknown): GitHubIntegrationError {
    return new GitHubIntegrationError(cause instanceof Error ? cause.message : String(cause), { cause })
  }
}
export { worker } from "./worker.ts"
export { additionalRunId } from "./worker.ts"
export type {
  GitHubAdditionalRun,
  GitHubClient,
  RemoteProject,
  GitHubWorkflowParameters,
  RemoteWorkflowParameters,
  WorkerEnvironment,
  WorkerOptions,
  WorkflowParameters,
} from "./worker.ts"

export interface Environment extends Cloudflare.WorkflowEnvironment, WorkerEnvironment {}

const credentials = (environment: Environment): GitHub.GitHubAppCredentials => ({
  appId: environment.GITHUB_APP_ID,
  privateKey: environment.GITHUB_PRIVATE_KEY,
})

const hasInteractiveContent = (value: unknown): boolean => {
  if (!value || typeof value !== "object") return false
  if (Array.isArray(value)) return value.some(hasInteractiveContent)
  const record = value as Record<string, unknown>
  return record.type === "actions" || record.type === "button" || "action_id" in record ||
    Object.values(record).some(hasInteractiveContent)
}

export interface HostFinalization<A> {
  readonly environment: Environment
  readonly parameters: WorkflowParameters
  readonly instanceId: string
  readonly step: WorkflowStep
  /** Host-owned export capabilities, never exposed to project actions. */
  readonly exports: unknown
  readonly value: A
  readonly card: RunCard
  /** Update the SAME maintained message. Keys must be stable across Workflow replay. */
  readonly publish: (key: string, presentation?: { readonly text: string; readonly blocks: ReadonlyArray<SlackBlock> }, threadKey?: string) => Promise<void>
  /** Optional status/evidence only; no approval controls, missing ACK never creates another root. */
  readonly observe?: (key: string, presentation?: { readonly text: string; readonly blocks: ReadonlyArray<SlackBlock> }, threadKey?: string) => Promise<void>
}

/** A trusted continuation may inspect the actual failed attempt. It cannot
 * replace primary CI's result; any independent verification has its own purpose.
 */
export interface HostFailure extends Omit<HostFinalization<never>, "value" | "publish"> {
  readonly runner: Cloudflare.Runner
  readonly attempt: CI.WorkflowAttempt
  readonly error: unknown
  /** A distinct reporter: independent verification never updates primary CI. */
  readonly report: CI.RuntimeEventHandler
}

/** The host image a run was started in again, when its workflow asked for one with CI.image. */
export const runImage = (parameters: WorkflowParameters): string | undefined => {
  const image = (parameters as { readonly image?: unknown }).image
  return CIInternal.isHostImageName("image", image) ? image : undefined
}

/** The host image a run builds: the CI.image its workflow asked for and the host lacks, or its project's
 * dependencies (`dependencyBuild`). A run that carries a build it can't recognize fails: taken for the
 * project's own run, it would run its checks, secrets and deploy. */
export const runBuild = (parameters: WorkflowParameters): string | undefined => {
  const { build, dependencyBuild } = parameters as { readonly build?: { readonly image?: unknown } | null; readonly dependencyBuild?: unknown }
  if (build === undefined && dependencyBuild === undefined) return undefined
  const image = build?.image
  if (!CIInternal.isHostImageName(dependencyBuild === undefined ? "image" : "dependencies", image))
    throw new Error(`This run builds an image the host doesn't recognize: ${JSON.stringify(image)}`)
  return image
}

/** The run's workspace, and its own Container's name; its checks' Containers are forks of it
 * (`Cloudflare.forkedWorkspaceName`). A run again in another host image (CI.image), and a run's
 * image build, get workspaces of their own. */
export const runWorkspaceId = (parameters: WorkflowParameters, instanceId: string): string => {
  const build = runBuild(parameters), image = runImage(parameters)
  return build ? `${instanceId}:build-${build}` : image ? `${instanceId}:${image}` : instanceId
}

export interface WorkflowEntrypointOptions<A = unknown> extends Omit<Cloudflare.WorkflowEntrypointOptions<Environment, WorkflowParameters>, "checkCache" | "stepResultCache" | "root" | "cache" | "container"> {
  /** Workspace container options. A function selects them from the host's
   * deployment-time environment, such as a configured instance type. */
  readonly container?: Cloudflare.WorkspaceContainerOptions | ((environment: Environment, parameters: WorkflowParameters) => Cloudflare.WorkspaceContainerOptions)
  /** Workspace cache transport. A function selects it from trusted run
   * parameters, like `root`; `undefined` keeps the default task cache. */
  readonly cache?: CI.WorkspaceCachePolicy | false |
    ((parameters: WorkflowParameters) => CI.WorkspaceCachePolicy | false | undefined)
  /** Project directory within the checkout. A function selects it from trusted
   * run parameters, e.g. a host-selected `project.root`; never webhook content. */
  readonly root?: string | ((parameters: WorkflowParameters) => string | undefined)
  /** Host-owned display link for this selected native Workflow, shared by
   * GitHub checks, Slack cards and finalization. Never project parameters. */
  readonly detailsUrl?: (environment: Environment, instanceId: string) => string | undefined
  /** Host-authored only. Journal each side effect using the supplied native step;
   * never automatically replay a command whose result is unavailable. */
  readonly onFailure?: (context: HostFailure) => Promise<void>
  /** Private host hydration; projects cannot supply a previous attempt object. */
  readonly rerun?: (environment: Environment, context: {
    readonly runner: Cloudflare.Runner
    readonly exports: unknown
    readonly instanceId: string
    readonly parameters: WorkflowParameters
    readonly step: WorkflowStep
  }) => Promise<CI.WorkflowRerun | undefined>
  /** Opt-in for self-hosted remote runs: resolve this host App's installation,
   * borrow a repository-only Contents-read token, revoke after checkout. */
  readonly remoteGitHubCheckout?: boolean
  /** Host-owned checkout credential for other trusted remotes, such as an
   * Artifacts read token. Undefined keeps the default checkout. */
  readonly remoteCheckout?: (environment: Environment, parameters: WorkflowParameters) =>
    ((checkout: (token: string | undefined) => Promise<void>) => Promise<void>) | undefined
  readonly stepResultCache?: (environment: Environment, context: {
    readonly runner: Cloudflare.Runner
    readonly exports: unknown
    readonly instanceId: string
    readonly parameters: WorkflowParameters
  }) => CI.StepResultCache
  /** Trusted host capabilities stay outside the project workspace. */
  readonly checkCache?: (environment: Environment, context: {
    readonly runner: Cloudflare.Runner
    readonly exports: unknown
    readonly instanceId: string
    readonly parameters: WorkflowParameters
  }) => CI.CheckCache
  /** The bot token for one Slack message per question, where the project names the channel (`Slack.layer`). Never a step's. */
  readonly slackToken?: (environment: Environment) => string | undefined
  /** One live status line in Slack; per-step details and host review frames in its thread. */
  readonly slackLayout?: "status-thread"
  /** Explicit destination opt-in: bounded, redacted failed-command output in step replies only. */
  readonly slackCommandOutput?: "failed"
  /** Host-owned, journaled file upload. Only receives bounded, redacted output;
   * an unavailable upload keeps the inline failure excerpt. Never project code.
   */
  readonly slackCommandLog?: (context: {
    readonly exports: unknown; readonly instanceId: string; readonly stepId: string
    readonly threadTs: string; readonly text: string
  }) => Promise<{ ok: true; fileId: string } | { ok: false }>
  /** Trusted display-only total. Unknown runtime steps disable the progress bar. */
  readonly slackProgressSteps?: (parameters: WorkflowParameters) => ReadonlyArray<string>
  /** Trusted per-command environment. `run` names the Workflow instance and the
   * step issuing the command, so a host can scope and later revoke credentials. */
  readonly commandEnvironment?: (environment: Environment, parameters: WorkflowParameters,
    run: { readonly instanceId: string; readonly stepId: string; readonly exports: unknown;
      /** The host's secrets this command is granted, by name: give it no other. */
      readonly secrets: ReadonlyArray<string> }) => Promise<Record<string, string>>
  /** Host policy chooses outbound channels per run, without removing approval credentials. */
  readonly notificationChannels?: (environment: Environment, parameters: WorkflowParameters) => NotificationChannels
  /** Additional host-only destinations; credentials stay in provider closures. */
  readonly notificationProviders?: (environment: Environment, parameters: WorkflowParameters) => ReadonlyArray<NotificationProvider>
  /** Trusted host continuation, outside CI actions. Success remains pending until it returns.
   * Use sibling step.do/waitForEvent calls for durable side effects; never uploaded project code.
   */
  readonly finalize?: (context: HostFinalization<A>) => Promise<void>
  /** Opt-in separation of successful code checks from deployment finalization.
   * Only GitHub runs create the separate check. Mandatory execution evidence
   * still gates CI; finalization failure still errors the native Workflow.
   */
  readonly finalizationCheck?: (parameters: WorkflowParameters) => string | undefined
  /** Public evidence only, attached to the terminal plan. Runs in a durable
   * host checkpoint; never expose keys, raw logs or project capabilities here. */
  readonly executionEvidence?: (context: {
    readonly exports: unknown
    readonly parameters: WorkflowParameters
    readonly instanceId: string
    /** Trusted adapter must explicitly select public fields; never return a Workspace. */
    readonly value: A
  }) => Promise<unknown>
}

const approvalUrl = async (
  environment: Environment,
  instanceId: string,
  requestId: string,
): Promise<string | undefined> => {
  if (!environment.EFFECT_CI_PUBLIC_URL || !environment.EFFECT_CI_API_TOKEN) {
    return undefined
  }

  const origin = environment.EFFECT_CI_PUBLIC_URL.replace(/\/$/, "")
  const token = await approvalToken(
    environment.EFFECT_CI_API_TOKEN,
    instanceId,
    requestId,
  )

  return `${origin}/runs/${encodeURIComponent(instanceId)}/approvals/${encodeURIComponent(requestId)}?token=${token}`
}

const approvalLimit = 7 * 24 * 60 * 60 * 1000

const approvalHandler = (
  environment: Environment,
  instanceId: string,
  step: WorkflowStep,
  notify: (requestId: string, url: string) => Promise<void>,
  details?: string,
  /** The Slack channel message of a question that names a channel. */
  message?: (channel: string, message: Pick<ApprovalMessage, "title" | "summary" | "ended">, sent?: SentMessage) => Promise<SentMessage>,
): CI.ApprovalHandler => ({
  request: (request) => Effect.tryPromise({
    try: async () => {
      let posted: SentMessage | undefined
      const slack = (request as { readonly [CIInternal.slackChannel]?: string })[CIInternal.slackChannel]
      /** Its own step each, so a replay posts nothing twice. No answer waits for a Slack that doesn't take it. */
      const tell = async (ended?: string) => {
        if (!slack || !message || ended && !posted?.ts) return
        const sent = await step.do(`notification:${ended ? "answered" : "question"}:${request.requestId}`, { retries: { limit: 0, delay: "1 second" }, timeout: "40 seconds" },
          async () => ({ ...await message(slack, { title: request.title, summary: request.summary, ...(ended ? { ended } : {}) }, posted) })).catch(() => undefined)
        if (!ended) posted = sent
      }
      const ask = async () => {
        const url = await approvalUrl(environment, instanceId, request.requestId)
        // Unique per approval, even when one step asks the same question twice.
        const name = request.requestId.slice(request.workflowId.length + 1)

        const type = await approvalEventType(request.requestId)

        // The pending request, on the run's event stream: whoever follows the run
        // (effect-ci push) can show it and answer it.
        const release = environment.EFFECT_CI_CLI_VERSION
        const asked: { readonly askedAt: number; readonly approval: { readonly release?: string } } = await step.do(`approval:request:${name}`, async () => ({
          askedAt: Date.now(),
          approval: {
            ...(release ? { release } : {}),
            requestId: request.requestId,
            stepId: request.stepId,
            title: request.title,
            summary: request.summary,
            ...(request.approveLabel ? { approveLabel: request.approveLabel } : {}),
            ...(request.rejectLabel ? { rejectLabel: request.rejectLabel } : {}),
            path: `runs/${encodeURIComponent(instanceId)}/approvals/${encodeURIComponent(request.requestId)}`,
            ...(details ? { detailsUrl: details } : {}),
          },
        }))
        await tell()

        if (hasNotificationChannels(environment) && url) {
          await notify(request.requestId, url)
        }

        let held = (request as { readonly [CIInternal.heldApproval]?: CIInternal.HeldApproval })[CIInternal.heldApproval]
        /** Whether the machine that asked is still there. An answer to one that is gone counts for nothing: its step asks anew. */
        const here = async (held: CIInternal.HeldApproval) => {
          if (await step.do(`approval:held:${name}`, { retries: { limit: 2, delay: "1 second" } }, held.here).catch(() => false)) return
          held.lost()
          throw new Error("The machine that asked is gone")
        }

        // 7 days in all, however often something unclear arrives.
        for (let wait = 1, timeout = held?.ms ?? approvalLimit; ; wait++) {
          const again = wait > 1 ? ` (wait ${wait})` : ""
          const event = await step.waitForEvent(`approval:${name}${again}`, { type, timeout }).catch((error: unknown) => {
            if (!held) throw error
          })
          const answer = event && approvalAnswer(event.payload)
          if (answer) {
            if (held && answer.decision === "approved") await here(held)
            // On the run's event stream, as the request is: whoever still asks it stops, and can say who answered.
            // One that comes under another release than the question's counts for nothing. An answer recorded before the update stays.
            const updated = release !== undefined && asked.approval.release !== release
            const told: { readonly answered?: unknown } | undefined = await step.do(`approval:answered:${name}`, async () => updated ? { stdout: CIInternal.hostUpdated } : { answered: { requestId: request.requestId, ...answer } }).catch(() => undefined)
            if (updated && !told?.answered) throw new Error(CIInternal.hostUpdated)
            return answer
          }
          if (held) {
            // Workflows keeps an answer that comes from here on for the next wait: the same question, so it counts there, once.
            await here(held)
            await held.save()
            held = undefined
            timeout = approvalLimit
            if (!event) continue
          }
          await step.do(`approval:unclear:${name}${again}`, async () => ({
            stdout: `That was no answer to "${request.title}", so it still waits. Send ${type} with no payload to approve, or with {"decision": "no"} to reject.`,
          }))
          timeout = Math.min(approvalLimit, Math.max(1_000, asked.askedAt + approvalLimit - new Date(event!.timestamp).getTime()))
        }
      }
      try {
        const answer = await ask()
        await tell(`${answer.decision === "approved" ? "Approved" : "Rejected"} by ${answer.actor}`)
        return answer
      } catch (error) {
        await tell(error instanceof Error && error.message === CIInternal.hostUpdated ? CIInternal.hostUpdated : "It waits for no answer any more")
        throw error
      }
    },
    catch: GitHubIntegrationError.from,
  }),
})

/** `shop · main · 0ef2dfd`: the project, the branch its commit is for, and the commit. */
const runName = ({ repository, ref, revision, ...more }: WorkflowParameters): string => {
  const queue = (more as { readonly queue?: { readonly base?: string } }).queue?.base
  return [repository.replace(/\/+$|\.git$/g, "").split("/").at(-1), queue ?? ref?.replace(/^refs\/heads\//, ""), revision.slice(0, 7)].filter(Boolean).join(" · ")
}

const isGitHubRun = (
  parameters: WorkflowParameters,
): parameters is GitHubWorkflowParameters => parameters.trigger === "github"

export const workflowEntrypoint = <A>(
  workflow: CI.Workflow<A> | ((environment: Environment, parameters: WorkflowParameters, exports: unknown, instanceId: string) => CI.Workflow<A>),
  options: WorkflowEntrypointOptions<A> = {},
) => class GitHubCloudflareWorkflow extends WorkflowEntrypoint<
  Environment,
  WorkflowParameters
> {
  override async run(
    event: Readonly<WorkflowEvent<WorkflowParameters>>,
    step: WorkflowStep,
  ) {
    // Factories are trusted host code, never source uploaded by a remote caller.
    const definition = typeof workflow === "function" ? workflow(this.env, event.payload, this.ctx.exports, event.instanceId) : workflow
    const binding = this.env.Workspace ??
      (this.ctx.exports as unknown as {
        readonly WorkspaceContainer?: DurableObjectNamespace
      }).WorkspaceContainer

    if (!binding) {
      throw new Error("WorkspaceContainer is not exported or bound")
    }

    const github = isGitHubRun(event.payload) ? event.payload : undefined
    const token = github
      ? () => GitHub.createInstallationToken(credentials(this.env), github.installationId)
      : undefined
    const remoteCheckout = github ? undefined : options.remoteCheckout?.(this.env, event.payload)
    const root = typeof options.root === "function" ? options.root(event.payload) : options.root
    const cache = typeof options.cache === "function" ? options.cache(event.payload) : options.cache
    // Supersede per check, by inputs, on the run's branch (Cloudflare.branchSupersede).
    const supersede = await options.supersede?.(this.env, { exports: this.ctx.exports, parameters: event.payload })
    const workspaceId = runWorkspaceId(event.payload, event.instanceId)
    // A host-wide Container cap: a check past it waits for a slot (Cloudflare.RunnerOptions.containerSlots).
    const slots = options.containerSlots?.(this.env, { exports: this.ctx.exports, instanceId: event.instanceId, parameters: event.payload })
    const runner = Cloudflare.makeRunner({
      ...(options.durableCommands ? { durableCommands: true } : {}),
      ...(options.checkEvents ? { checkEvents: { instanceId: event.instanceId, context: event.payload, ran: (stepId, what) => options.commandRan?.(event.payload, stepId, what) } } : {}),
      ...(slots ? { containerSlots: slots } : {}),
      binding,
      ...(options.commandEnvironment ? { commandEnvironment: (stepId: string, secrets: ReadonlyArray<string>) => options.commandEnvironment!(this.env, event.payload, { instanceId: event.instanceId, stepId, exports: this.ctx.exports, secrets }) } : {}),
      cache: cache ?? { key: "task-cache", keyFiles: [] },
      ...(options.container ? { container: typeof options.container === "function" ? options.container(this.env, event.payload) : options.container } : {}),
      repository: event.payload.repository,
      ...(root ? { root } : {}),
      ...(options.reuseWorkspace === undefined
        ? {}
        : { reuseWorkspace: options.reuseWorkspace }),
      ...(options.workspaceSnapshots ? { workspaceSnapshots: options.workspaceSnapshots } : {}),
      revision: event.payload.revision,
      step,
      ...(supersede ? { supersede } : {}),
      // Source credentials cannot write checks/comments or read another installed
      // repository. Reporting retains its independent host-only credential path.
      ...(github ? { token: () => GitHub.createInstallationToken(credentials(this.env), github.installationId, github.repositoryName.split("/")[1] ?? "") } : {}),
      ...(remoteCheckout ? { withCheckoutToken: remoteCheckout } : !github && options.remoteGitHubCheckout ? {
        withCheckoutToken: (checkout: (token: string | undefined) => Promise<void>) =>
          GitHub.withRepositoryCheckoutToken(credentials(this.env), event.payload.repository, checkout),
      } : {}),
      workspaceId,
    })
    let operation = 0
    const workflowDetailsUrl = options.detailsUrl?.(this.env, event.instanceId) ?? github?.detailsUrl ?? runPageUrl(this.env, event.instanceId)
    const finalizationName = github && options.finalize ? options.finalizationCheck?.(event.payload) : undefined
    const reporter = github && token ? new GitHub.Reporter(
      {
        executionEnvironment: "Cloudflare",
        token: "",
        redactValues: Object.values(this.env).filter((value): value is string => typeof value === "string" && value.length > 0),
        repository: github.repositoryName,
        sha: event.payload.revision,
        summaryCheckId: github.summaryCheckId,
        ...(finalizationName ? { completionScope: "ci" as const } : {}),
        externalId: github.deliveryId,
        ...(workflowDetailsUrl ? { detailsUrl: workflowDetailsUrl } : {}),
      },
      {
        createCheck: (request) => step.do(
          `github:create-check:${operation++}`,
          async () => GitHub.createCheck({ ...request, token: await token() }),
        ),
        updateCheck: (request) => step.do(
          `github:update-check:${operation++}`,
          async () => GitHub.updateCheck({ ...request, token: await token() }),
        ),
      },
    ) : undefined

    let slackMessageTs: string | undefined
    let discordMessageId: string | undefined
    let notificationQueue = Promise.resolve()
    // Unknown checkpoint/POST acknowledgements must not post another root.
    // Additional providers still receive subsequent semantic snapshots.
    let presentationBlocked = false
    // Slack kept refusing: nothing waits for it, until it takes a message again.
    let slackRefusing = false
    const threadMessages = new Map<string, string>()
    const blockedThreads = new Set<string>()
    let latestThread: string | undefined
    const channels = options.notificationChannels?.(this.env, event.payload) ?? this.env
    const slackAnswers = Boolean(this.env.SLACK_SIGNING_SECRET && this.env.SLACK_APP_ID && this.env.SLACK_TEAM_ID && this.env.SLACK_APPROVER_IDS && this.env.SLACK_CHANNEL_ID)
    /** Whether a question is in the channel message, with its buttons. Otherwise its step's reply has it. */
    const asksInChannel = slackAnswers && Boolean(this.env.EFFECT_CI_PUBLIC_URL && this.env.EFFECT_CI_API_TOKEN)
    const card = new RunCard({
      instanceId: event.instanceId,
      repository: github?.repositoryName ?? event.payload.repository,
      revision: event.payload.revision,
      slackApprovalsEnabled: slackAnswers,
      ...(workflowDetailsUrl ? { detailsUrl: workflowDetailsUrl } : {}),
    }, { ...(options.slackCommandOutput === "failed" ? { failedCommandOutput: {
      redactValues: Object.values(this.env).filter((value): value is string => typeof value === "string"),
    } } : {}), ...(options.slackProgressSteps ? { progressSteps: options.slackProgressSteps(event.payload) } : {}) })
    const notificationProviders = options.notificationProviders?.(this.env, event.payload) ?? []
    const notifications = notificationLayer(notificationProviders, (provider, key, deliver) =>
      step.do(`notification-provider:${provider}:${key}`, {
        retries: { limit: 0, delay: "1 second" }, timeout: "20 seconds",
      }, deliver))
    const notify = (key: string, update: () => boolean, override?: { readonly text: string; readonly blocks: ReadonlyArray<SlackBlock> }, required = false, threadKey?: string, last = false): Promise<void> => {
      const delivery = notificationQueue.then(async () => {
        if (!update()) return
        const deliveries = await Effect.runPromise(Effect.gen(function*() {
          const service = yield* Notifications
          return yield* service.publish(key, card.snapshot())
        }).pipe(Effect.provide(notifications)))
        if (deliveries.some((delivery) => delivery.status === "failed")) {
          console.warn("CI notification provider delivery failed; execution continues")
        }
        if (!hasNotificationChannels(channels)) return
        if (presentationBlocked) {
          if (required) throw new NotificationDeliveryUnavailable()
          return
        }
        const policy = { retries: { limit: 0, delay: "1 second" }, timeout: "20 seconds" } as const
        const deliveryStep = async (name: string, deliver: () => Promise<NotificationResult>, observational = false): Promise<NotificationResult | undefined> => {
          try {
            const result = await step.do(name, policy, deliver)
            slackRefusing = result.slackThrottled ?? (result.slackMessageTs ? false : slackRefusing)
            return result
          }
          catch {
            if (!observational) presentationBlocked = true
            if (required && !observational) throw new NotificationDeliveryUnavailable()
            // This receipt is observational, not approval or business authority.
            // Do not expose upstream errors, which may contain webhook secrets.
            try {
              await step.do(`notification-delivery-failed:${name}`, policy, async () => ({
                status: "failed", reason: "checkpoint", reconciliationRequired: true,
              }))
            } catch { /* presentation diagnostics cannot replace the business outcome */ }
            console.warn("CI notification checkpoint failed; reconciliation required; execution continues")
            return undefined
          }
        }
        const threaded = options.slackLayout === "status-thread" && Boolean(channels.SLACK_BOT_TOKEN && channels.SLACK_CHANNEL_ID)
        const presentation = threaded ? card.render({ statusOnly: true }) : override ?? card.render()
        const deliver = () => sendNotification(
          channels,
          presentation.text,
          fetch,
          slackMessageTs,
          presentation.blocks,
          discordMessageId,
          { privateImageValidation: required, once: slackRefusing && !last },
        )
        const result = await deliveryStep(`notification:${key}`, deliver)
        if (!result) return
        if (required && ((slackMessageTs && result.slackMessageTs !== slackMessageTs) ||
            (discordMessageId && result.discordMessageId !== discordMessageId)))
          throw new Error("Host finalization notification identity mismatch")
        slackMessageTs = result.slackMessageTs ?? slackMessageTs
        discordMessageId = result.discordMessageId ?? discordMessageId

        if (result.failed && required) throw new NotificationDeliveryUnavailable()
        if (result.failed) {
          // A root with no acknowledged identity is not safe to recreate later, unless Slack surely took none.
          if ((channels.SLACK_BOT_TOKEN && !slackMessageTs && !result.slackThrottled) ||
              (channels.DISCORD_WEBHOOK_URL && !discordMessageId)) presentationBlocked = true
          console.warn("CI notification delivery failed; execution continues")
        }
        if (threaded && threadKey && slackMessageTs) {
          latestThread = threadKey
          const failed = () => { blockedThreads.add(threadKey); if (required) throw new NotificationDeliveryUnavailable() }
          if (blockedThreads.has(threadKey)) { failed(); return }
          const slack = { SLACK_BOT_TOKEN: channels.SLACK_BOT_TOKEN!, SLACK_CHANNEL_ID: channels.SLACK_CHANNEL_ID! }
          let ts = threadMessages.get(threadKey), shown: string | undefined
          if (!ts) {
            // Establish a known reply before uploading an image frame or exposing a capability.
            // A lost post ACK blocks this step permanently; never repost it on a later update.
            const initial = required ? { text: `Preparing ${threadKey}`, blocks: [{ type: "section", text: { type: "plain_text", text: `Preparing ${threadKey}`.slice(0, 3000) } }] } :
              override ?? card.render({ onlyStep: threadKey })
            const posted = await deliveryStep(`notification:${key}:thread-post`, () => sendNotification(slack,
              initial.text, fetch, undefined, initial.blocks,
              undefined, { slackThreadTs: slackMessageTs!, once: slackRefusing }))
            if (posted?.slackThrottled && !required) return
            if (posted?.slackMessageTs === slackMessageTs && required)
              throw new Error("Host finalization thread identity mismatch")
            if (!posted || posted.failed || !posted.slackMessageTs || posted.slackMessageTs === slackMessageTs) { failed(); return }
            ts = posted.slackMessageTs
            threadMessages.set(threadKey, ts)
            shown = JSON.stringify(initial)
          }
          const log = !override && card.commandLog(threadKey)
          if (log && options.slackCommandLog) {
            try {
              const receipt = await step.do(`notification:command-log:${threadKey}`, { retries: { limit: 0, delay: "1 second" }, timeout: "20 seconds" },
                () => options.slackCommandLog!({ exports: this.ctx.exports, instanceId: event.instanceId,
                  stepId: threadKey, threadTs: slackMessageTs!, text: log }))
              if (receipt.ok) card.attachCommandLog(threadKey, receipt.fileId)
            } catch { /* journaled uncertainty retains inline output, never blocks the run */ }
          }
          const detail = override ?? card.render({ onlyStep: threadKey })
          if (JSON.stringify(detail) === shown) return
          const updated = await deliveryStep(`notification:${key}:thread-update`, () => sendNotification(slack,
            detail.text, fetch, ts, detail.blocks, undefined, { privateImageValidation: required, once: slackRefusing }))
          if (updated?.slackThrottled && !required) return
          if (updated && !updated.failed && updated.slackMessageTs !== ts && required)
            throw new Error("Host finalization thread identity mismatch")
          if (!updated || updated.failed || updated.slackMessageTs !== ts) failed()
        }
      })

      // Only transport unavailability releases the presentation queue. Validation,
      // identity and required persistence failures remain poisonous/authoritative.
      notificationQueue = delivery.catch((error) => {
        if (!(error instanceof NotificationDeliveryUnavailable)) throw error
      })
      // The caller awaits delivery; retain a poisoned queue for later callers
      // without creating a second unhandled rejection for the same failure.
      void notificationQueue.catch(() => undefined)
      return delivery
    }

    let deferredCompletion: Extract<CI.RuntimeEvent, { type: "workflow.completed" }> | undefined
    let finalizationCheck: GitHub.CheckRun | undefined
    let evidence: unknown
    let evidenceCollected = false
    const finalizationOnce = { retries: { limit: 0, delay: "1 second" }, timeout: "1 minute" } as const
    const collectEvidence = async (value: A) => {
      if (options.executionEvidence) {
        evidence = await step.do("host-execution-evidence", () => options.executionEvidence!({
          exports: this.ctx.exports, parameters: event.payload, instanceId: event.instanceId, value,
        }) as Promise<any>)
      }
      evidenceCollected = true
    }
    const finishFinalizationCheck = async (conclusion: "success" | "failure") => {
      if (!github || !token || !finalizationCheck || !finalizationName) return
      const checkId = finalizationCheck.id
      await step.do(`github:finalization-check:${conclusion}`, finalizationOnce, async () => GitHub.updateCheck({
        token: await token(), repository: github.repositoryName, checkId, name: finalizationName,
        status: "completed", conclusion,
        title: conclusion === "success" ? "Deployment finalization completed" : "Deployment finalization needs attention",
        summary: conclusion === "success"
          ? "Code checks and required evidence passed; the separate deployment finalizer completed."
          : "Code checks and required evidence passed. Deployment finalization did not complete; inspect the native release/approval/rollback history. This is not a deployment success or a new approval.",
        ...(workflowDetailsUrl ? { detailsUrl: workflowDetailsUrl } : {}),
      }))
    }
    const observe: NonNullable<HostFinalization<A>["observe"]> = (key, presentation, threadKey) => {
      if (!/^[A-Za-z0-9:_-]{1,128}$/.test(key) ||
          (threadKey !== undefined && !/^[A-Za-z0-9:%_ -]{1,128}$/.test(threadKey)) ||
          hasInteractiveContent(presentation?.blocks))
        throw new Error("Invalid observational presentation")
      if (!hasNotificationChannels(channels) || presentationBlocked ||
          (channels.SLACK_BOT_TOKEN && channels.SLACK_CHANNEL_ID && !slackMessageTs)) return Promise.resolve()
      return notify(`host-observe:${key}`, () => true, presentation, false, threadKey)
    }
    let actualAttempt: CI.WorkflowAttempt | undefined
    let attemptRecorded = false
    const onAttempt: CI.WorkflowAttemptHandler | undefined = options.onAttempt || options.onFailure ? async attempt => {
      actualAttempt = attempt
      attemptRecorded = false
      if (options.onAttempt) await Cloudflare.makeHostAttemptHandler(step, options.onAttempt, {
        environment: this.env, exports: this.ctx.exports,
        instanceId: event.instanceId, parameters: event.payload,
      })(attempt)
      attemptRecorded = true
    } : undefined
    let followUpReporter: GitHub.Reporter | undefined
    let followUpOperation = 0
    const reportFollowUp: CI.RuntimeEventHandler = async runtimeEvent => {
      if (!github || !token) return
      followUpReporter ??= new GitHub.Reporter({ executionEnvironment: "Cloudflare", token: "",
        redactValues: Object.values(this.env).filter((value): value is string => typeof value === "string" && value.length > 0),
        repository: github.repositoryName, sha: event.payload.revision, externalId: `${github.deliveryId}:failure-follow-up`,
        ...(workflowDetailsUrl ? { detailsUrl: workflowDetailsUrl } : {}),
      }, {
        createCheck: request => step.do(`github:follow-up:create-check:${followUpOperation++}`, finalizationOnce,
          async () => GitHub.createCheck({ ...request, token: await token() })),
        updateCheck: request => step.do(`github:follow-up:update-check:${followUpOperation++}`, finalizationOnce,
          async () => GitHub.updateCheck({ ...request, token: await token() })),
      })
      await followUpReporter.report(runtimeEvent)
    }
    try {
      if (finalizationName !== undefined && (typeof finalizationName !== "string" || !finalizationName.trim() || finalizationName.length > 128 || /[\x00-\x1f\x7f]/.test(finalizationName)))
        throw Error("Invalid deployment finalization check name")
      const rerun = await options.rerun?.(this.env, { runner, exports: this.ctx.exports,
        instanceId: event.instanceId, parameters: event.payload, step })
      const schedule = event.payload.trigger === "remote" ? event.payload.schedule : undefined
      const queue = event.payload.trigger === "remote" ? event.payload.queue : undefined
      const runEvent = CIInternal.eventFromName(github ? "push" : schedule ? "schedule" : queue ? "merge_queue" : "workflow_dispatch", {
        provider: github ? "github" : "cloudflare",
        payload: schedule ?? (queue ? { merge_group: { base_ref: `refs/heads/${queue.base}`, head_sha: event.payload.revision } } : event.payload),
        ...(event.payload.ref ? { ref: event.payload.ref } : {}),
        sha: event.payload.revision,
        source: {
          kind: "git",
          repository: event.payload.repository,
          revision: event.payload.revision,
        },
      })
      await Cloudflare.planWorkspaceFanout(runner, step, definition, runEvent)
      // A Workflow replays run() after every wait, so a workflow's own notifiers would post again.
      // The host posts its own durable run card instead.
      const result = await Effect.runPromise(Cloudflare.withWobsLogging(CI.run(CI.workflow(definition.id, definition.effect), {
        ...(rerun ? { rerun } : {}),
        approval: approvalHandler(this.env, event.instanceId, step, (requestId, url) =>
          notify(`${requestId}:review`, () => {
            card.setReviewUrl(url)

            return true
            // Nothing else happens until somebody answers: no later event makes up for it.
          }, undefined, false, undefined, true), workflowDetailsUrl, options.slackToken && ((channel, message, sent) =>
          sendApprovalMessage(options.slackToken!(this.env), channel, { ...message, url: workflowDetailsUrl, from: runName(event.payload) }, sent))),
        ci: true,
        env: "cloudflare",
        event: runEvent,
        executor: runner.executor,
        actionExecutor: runner.actionExecutor,
        ...(onAttempt ? { onAttempt } : {}),
        onEvent: async (runtimeEvent: CI.RuntimeEvent) => {
          if ((options.finalize || options.executionEvidence || options.onAttempt) && runtimeEvent.type === "workflow.completed" && runtimeEvent.conclusion === "success") {
            deferredCompletion = runtimeEvent
            return
          }
          await reporter?.report(runtimeEvent)
          const key = runtimeEvent.type === "step.status"
              ? `${runtimeEvent.stepId}:${runtimeEvent.status}`
              : runtimeEvent.type === "step.command.failed" ? `${runtimeEvent.stepId}:command-failed`
              : runtimeEvent.type === "step.command.unavailable" ? `${runtimeEvent.stepId}:command-unavailable`
              : runtimeEvent.type === "approval.resolved"
                ? `${runtimeEvent.requestId}:${runtimeEvent.decision}`
                : runtimeEvent.type === "approval.requested"
                  ? `${runtimeEvent.requestId}:waiting`
                : runtimeEvent.type
          // Rebuild checklist state on replay and serialize concurrent edits.
          const threadKey = runtimeEvent.type === "step.command.failed" || runtimeEvent.type === "step.command.unavailable" ? runtimeEvent.stepId :
            // One reply per step, once it has ended. What changes later edits it.
            runtimeEvent.type === "step.status" && (["complete", "reused", "verified", "warning", "failed"].includes(runtimeEvent.status) || threadMessages.has(runtimeEvent.stepId)) ||
            runtimeEvent.type === "approval.requested" && !asksInChannel ||
            runtimeEvent.type === "approval.resolved" && threadMessages.has(runtimeEvent.stepId) ? runtimeEvent.stepId : undefined
          await notify(key, () => card.update(runtimeEvent), undefined, false,
            threadKey, runtimeEvent.type === "workflow.completed")
        },
        output: "silent",
        ...(event.payload.trigger === "remote" && event.payload.force ? { force: true } : {}),
        ...(options.secrets ? { secrets: options.secrets(this.env) } : {}),
        source: runner.source,
        workspaceFileSystem: runner.fileSystem,
        ...(options.checkCache
          ? { checkCache: options.checkCache(this.env, { runner, exports: this.ctx.exports,
              instanceId: event.instanceId, parameters: event.payload }) }
          : {}),
        ...(options.stepResultCache
          ? { stepResultCache: options.stepResultCache(this.env, { runner, exports: this.ctx.exports,
              instanceId: event.instanceId, parameters: event.payload }) }
          : {}),
        ...(options.workspaceChanges ? { workspaceChanges: { changed: request => Effect.suspend(() =>
          options.workspaceChanges!(this.env, { runner, exports: this.ctx.exports,
            instanceId: event.instanceId, parameters: event.payload }).changed(request)) } } : {}),
        workspacePersistence: runner.persistence,
      }), { workflow: definition.id, instance: event.instanceId }, this.env))

      if (options.finalize) {
        if (!deferredCompletion) throw new Error("Missing successful build completion")
        if (finalizationName && github && token && reporter) {
          // Proof persistence is part of CI, never something a separate release
          // check may bypass. Keep the default combined behavior unchanged.
          await collectEvidence(result.value)
          await reporter.report(deferredCompletion)
          finalizationCheck = await step.do("github:finalization-check:create", finalizationOnce, async () => GitHub.createCheck({
            token: await token(), repository: github.repositoryName, sha: event.payload.revision,
            name: finalizationName, title: "Deployment finalization is running",
            summary: "Code checks and required evidence passed. Deployment, human review and rollback are tracked separately; no deployment success is claimed yet.",
            status: "in_progress", externalId: `${github.deliveryId}:finalization`,
            ...(workflowDetailsUrl ? { detailsUrl: workflowDetailsUrl } : {}),
          }))
        }
        await options.finalize({
          environment: this.env, parameters: event.payload, instanceId: event.instanceId,
          step, exports: this.ctx.exports, value: result.value, card,
          observe,
          publish: (key, presentation, threadKey) => {
            if (!/^[A-Za-z0-9:_-]{1,128}$/.test(key)) throw new Error("Invalid host finalization notification key")
            if (threadKey !== undefined && !/^[A-Za-z0-9:%_ -]{1,128}$/.test(threadKey)) throw new Error("Invalid host thread key")
            // Never create a replacement review card after a lost/failed build-card ACK.
            if (!hasNotificationChannels(channels) ||
                presentationBlocked ||
                (channels.SLACK_BOT_TOKEN && channels.SLACK_CHANNEL_ID && !slackMessageTs) ||
                (channels.SLACK_WEBHOOK_URL && !(channels.SLACK_BOT_TOKEN && channels.SLACK_CHANNEL_ID)))
              throw new NotificationDeliveryUnavailable()
            return notify(`host-finalize:custom:${key}`, () => true, presentation, true, threadKey ?? key)
          },
        })
        await finishFinalizationCheck("success")
      }
      if (!evidenceCollected) await collectEvidence(result.value)
      if (deferredCompletion) {
        if (!reporter?.isComplete) await reporter?.report(deferredCompletion)
        const completion = deferredCompletion
        await notify("host-finalize:completed", () => card.update(completion), undefined, false, undefined, true)
      }
      return options.executionEvidence ? { ...result.plan, evidence } : result.plan
    } catch (error) {
      if (options.onFailure && attemptRecorded && actualAttempt?.conclusion === "failure") {
        try {
          await options.onFailure({ environment: this.env, parameters: event.payload, instanceId: event.instanceId,
            step, exports: this.ctx.exports, card, observe, runner, attempt: actualAttempt, error, report: reportFollowUp })
        } catch {
          // A repair/proposal observer cannot hide or replace the primary error.
          console.warn("Host failed-attempt continuation unavailable; original CI failure retained")
        }
        try { await followUpReporter?.abort() } catch { /* never replace primary failure or replay an uncertain write */ }
      }
      // A failed/expired deployment never rewrites already-completed CI. The
      // separate check and native Workflow still retain their actual failure.
      try { await finishFinalizationCheck("failure") } catch { /* retain original failure, never retry an uncertain create */ }
      if (deferredCompletion) {
        const failure = { ...deferredCompletion, conclusion: "failure" as const }
        // Delivery failures must not replace the original release/controller failure.
        try { if (!reporter?.isComplete) await reporter?.report(failure) } catch { /* abort below retains failure */ }
        notificationQueue = notificationQueue.catch(() => undefined)
        // A distinct terminal update to a known message is safe; never re-create an unacknowledged root.
        if (slackMessageTs || discordMessageId) {
          try { await notify("host-finalize:failed", () => card.update(failure), undefined, true, latestThread, true) } catch { /* retain original */ }
        }
      }
      if (deferredCompletion) {
        try { await reporter?.abort() } catch { /* retain the original host failure */ }
      } else await reporter?.abort()
      throw error
    } finally {
      // Push-driven supersession: runs waiting for this run's unfinished checks stop waiting.
      const coordinator = supersede?.coordinator
      if (coordinator) try { await step.do(lastStep, async () => { await coordinator.ended(workspaceId) }) } catch { /* never replace the run's outcome */ }
    }
  }
}

export { Cloudflare }
export { WorkspaceContainer, GitCheckoutOutbound } from "@effect-ci/cloudflare"
