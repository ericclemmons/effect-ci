/**
 * Runtime internals shared by the effect-ci CLI, runners and hosts. Not part of
 * the public `CI` API: workflows import `@effect-ci/ci` (`effect-ci` on npm),
 * and only runtime packages import `@effect-ci/ci/internal`.
 */
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { dirname, relative } from "node:path"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import type { NotifierLayer, StepAhead } from "./notify.ts"
export type { StepAhead }
import type { ApprovalRequest, Condition, Event, PlanApproval, PlanNode, PlannedCommand, Workflow, WorkflowPlan, WorkflowRerunPlan, Workspace } from "./index.ts"
export { eventFromName } from "./event.ts"
export { protectedOf, queueOf, queuesOf, type MergeQueueSettings } from "./merge-queue.ts"
/** The event tags a `CI.on` workflow handles: the host starts a run only for these. Empty for `CI.workflow` (every event). */
export const routesOf = (workflow: Workflow<unknown>): ReadonlyArray<Event["_tag"]> => workflowRoutes.get(workflow) ?? []
/** The event tags each `CI.on` workflow handles. */
export const workflowRoutes = new WeakMap<object, ReadonlyArray<Event["_tag"]>>()
/** Names an unnamed `CI.on` workflow: the CLI passes the project's name for a default export, the export name otherwise. */
export const nameWorkflow = (workflow: Workflow<unknown>, id: string): void => {
  if (workflowRoutes.has(workflow) && !named.has(workflow)) { named.add(workflow); (workflow as { id: string }).id = id }
}
const named = new WeakSet<object>()
export { before, commandPrinted, givenAnswers, grantedSecrets, heldApproval, slackChannel, uncached, type HeldApproval } from "./uncached.ts"

export { boundedCommandOutput, commandDiagnosticLimit, decodeCommandDiagnostics, encodeCommandDiagnostics, namesFailure, ownExitCode, plainText, unprefixed } from "./command-diagnostics.ts"
export { makeRuntimeObservers } from "./observers.ts"
export { fromRuntimeEvent, makeNotifiers, NotifierSecrets, runSummary } from "./notify.ts"
import * as SlackCard from "./slack-card.ts"
import { slackChannel } from "./uncached.ts"
/** The Slack run card the hosted GitHub app and effect-ci/slack share. */
export { SlackCard }
export { handleApprovalLink, mintApprovalLinks, readApprovalLink, type ApprovalLinkCheck, type ApprovalLinkClaims, type ApprovalLinks, type PendingApprovals } from "./approval-links.ts"
export { groupRuns as stepGroupRuns, transition as stepGroupTransition, type GroupRequest, type GroupState, type GroupStatus } from "./step-concurrency.ts"
import type { FailedCheck } from "./plan-checks.ts"
import type { Services } from "./provided.ts"
export type { FailedCheck, PlanChecks } from "./plan-checks.ts"
import { imageInputs } from "./image-inputs.ts"
import { answerCommand, type Asked } from "./answer-command.ts"
export { answerCommand, closedQuestions, hostUpdated, updatedActor, type Asked } from "./answer-command.ts"
import * as StepReplay from "./step-replay.ts"
export { modules } from "./step-replay.ts"
import * as Trace from "./trace.ts"
import { onHost } from "./step-environment.ts"
export { contextSources, imageInputs } from "./image-inputs.ts"
export { turboGoals, turboProject, type TurboGoals, type TurboManifest } from "./turbo-graph.ts"
export { scriptChains, setsShell, usualScripts } from "./script-parts.ts"
export { hideVariables, reportField, startedWith } from "./event-inputs.ts"
export { type Answer, askedByCommand, foundAnswers, givenAnswer, givenVariable, hiddenVariables, onHost, passed, stepEnvironment } from "./step-environment.ts"
export { codeUsed, type CodeUse } from "./workflow-code.ts"
export { givenSteps, startsBody } from "./given-services.ts"

/** What came of piping a step (`deploy.pipe(Effect.provide(…))`), with that step and what it was piped through. */
export const pipedSteps = new WeakMap<object, { readonly step: object; readonly through: ReadonlyArray<(self: unknown) => unknown> }>()
/** Steps `CI.step` created, with their ids and what they do; `isStep` recognizes them. */
export const stepDefinitions = new WeakMap<object, { readonly id: string; readonly definition: object }>()
/** `inline`: the workflow makes it while it runs, so it may hold what an earlier step returned. */
export interface AskedStep { readonly step: Effect.Effect<unknown, unknown, any>; readonly inline: boolean
  /** What the project provides to it where the workflow first asks for it, whether it provides anything there or later, and the
   * fields of the event its code used until then. */
  readonly services: Services; readonly provided: boolean; readonly used: ReadonlyArray<string> }
/** The one step ci.ts made with an id while it loaded. Undefined where it made more: the event may pick. */
export const loadedSteps = new Map<string, Effect.Effect<unknown, unknown, any> | undefined>()
/** Gathers every step a plan asks for, by id: exactly the one the workflow yields, exported or not. */
export const StepsAsked = Context.Reference<Map<string, AskedStep> | undefined>("@effect-ci/StepsAsked", { defaultValue: () => undefined })
/** While `id` runs by itself, the code that provides services to it stays where it asked for it: what a layer holds open is
 * open until `over` ends. `ready`: nothing else has to be found after it. */
export const StepReached = Context.Reference<{ readonly id: string; readonly ready: () => boolean; readonly over: Effect.Effect<void> } | undefined>("@effect-ci/StepReached", { defaultValue: () => undefined })
/** The services each step gets, by id, when a run asks for it away from the workflow's code. Others get what is around them. */
export const StepServices = Context.Reference<ReadonlyMap<string, Services>>("@effect-ci/StepServices", { defaultValue: () => new Map() })
/** A host asks a plan which checks to run, given those that failed. Undefined: nobody asks. */
export const ChecksAsked = Context.Reference<ReadonlyArray<FailedCheck> | undefined>("@effect-ci/ChecksAsked", { defaultValue: () => undefined })
/** How `effect-ci run` ends on a host when its step failed itself, when one the workflow asks for before it did (`--needs`),
 * and when what it needs did. Node.js and shells use none of these: a crash is never taken for one. */
export const checkExit = { own: 105, needed: 106, prerequisite: 107 } as const
/** The steps a run fails with, even where the code goes on without them: a host runs none of them anywhere else. `failed` hears of it. */
/** How long a host lets the workflow's code take to plan. */
export const PlanLimit = Context.Reference<number>("@effect-ci/PlanLimit", { defaultValue: () => 60_000 })
export const StepsNeeded = Context.Reference<{ readonly ids: ReadonlyArray<string>; readonly failed: () => void }>("@effect-ci/StepsNeeded", { defaultValue: () => ({ ids: [], failed: () => {} }) })
/** The step an export pipes through something. */
export const pipedStep = (value: unknown): Effect.Effect<unknown, unknown, any> | undefined =>
  typeof value === "object" && value !== null ? pipedSteps.get(value)?.step as Effect.Effect<unknown, unknown, any> | undefined : undefined
/** The export name of what a step does: `effect-ci run <name>` runs exactly that. */
export const exportNames = new WeakMap<object, string>()
/** Tells a plan which exports are steps (PlanNode.target). Never a workflow: one that ends in a step may skip or soften it. */
export const nameSteps = (module: Readonly<Record<string, unknown>>): void => {
  for (const [name, value] of Object.entries(module)) {
    if (!isStep(value)) continue
    const { id, definition } = stepDefinitions.get(value)!
    if (!exportNames.has(definition) || name === id) exportNames.set(definition, name)
  }
}

export class WorkflowPlanError extends Error {
  readonly _tag = "WorkflowPlanError"

  constructor(message: string) {
    super(message)
  }
}
/** ci.ts limits or repeats a step from outside it, which counts for nothing where a host runs the step by itself. */
export class LimitAroundStep extends WorkflowPlanError {}

/**
 * Selects the requested nodes and everything that transitively consumes them.
 * Ordering-only `after` edges do not carry values and therefore do not
 * invalidate downstream work.
 */
export const planRerun = (
  plan: WorkflowPlan,
  requested: ReadonlyArray<string>,
): WorkflowRerunPlan => {
  const nodes = new Map(plan.nodes.map((node) => [node.id, node]))
  const requestedIds = new Set(requested)
  const uniqueRequested = [...requestedIds]

  for (const id of uniqueRequested) {
    if (!nodes.has(id)) {
      throw new WorkflowPlanError(`Unknown workflow node: ${id}`)
    }
  }

  const dependents = new Map<string, Set<string>>()
  for (const node of plan.nodes) {
    for (const dependency of node.dependencies) {
      const children = dependents.get(dependency) ?? new Set<string>()
      children.add(node.id)
      dependents.set(dependency, children)
    }
  }

  const affected = new Set(uniqueRequested)
  const pending = [...uniqueRequested]
  for (let index = 0; index < pending.length; index += 1) {
    const id = pending[index]!
    for (const dependent of dependents.get(id) ?? []) {
      if (affected.has(dependent)) continue
      affected.add(dependent)
      pending.push(dependent)
    }
  }

  return {
    requested: plan.nodes.filter((node) => requestedIds.has(node.id)).map((node) => node.id),
    rerun: plan.nodes.filter((node) => affected.has(node.id)).map((node) => node.id),
    reuse: plan.nodes.filter((node) => !affected.has(node.id)).map((node) => node.id),
  }
}

/** The provider did not acknowledge the checkpoint; no process exit is known. */
export class CommandCheckpointError extends Error {
  readonly _tag = "CommandCheckpointError"
  readonly stage = "checkpoint-ack"
  readonly processExitCode = null
  readonly effects = "unknown"
  readonly stepId: string
  readonly command: string
  readonly cwd: string
  readonly checkpoint: string | undefined
  constructor(stepId: string, command: string, cwd: string, checkpoint?: string) {
    super(`Native command checkpoint acknowledgement failed (stage=checkpoint-ack; process exit unknown): ${command}. External effects may already exist; reconcile the same identity, never retry automatically`)
    this.name = "CommandCheckpointError"
    this.stepId = stepId
    this.command = command
    this.cwd = cwd
    this.checkpoint = checkpoint
  }
}

/** The container executor returned no process result. This is not an exit 1. */
export class CommandExecutionError extends Error {
  readonly _tag = "CommandExecutionError"
  readonly stage = "container-execution"
  readonly processExitCode = null
  readonly effects = "unknown"
  readonly stepId: string
  readonly command: string
  readonly cwd: string
  /** `hint`: what the host knows that may explain it, such as the Container running out of memory. */
  constructor(stepId: string, command: string, cwd: string, hint?: string) {
    super(`Container command result unavailable (stage=container-execution; process exit unknown): ${command}. External effects may already exist; reconcile the same identity, never retry automatically${hint ? `. ${hint}` : ""}`)
    this.name = "CommandExecutionError"
    this.stepId = stepId
    this.command = command
    this.cwd = cwd
  }
}

const approvalSuffix = (text: string): string =>
  text.toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^_+|_+$/g, "")

/** `EFFECT_CI_APPROVAL_DEPLOY=true` answers only the `deploy` action's request. */
export const approvalEnvironmentName = (stepId: string): string => `EFFECT_CI_APPROVAL_${approvalSuffix(stepId)}`

/**
 * An approval's own id: its title, so `CI.approval({ title: "Ship it?" })` is `SHIP_IT`
 * wherever it is asked. A title without letters or digits falls back to the step.
 */
export const approvalId = (request: { readonly stepId: string; readonly title: string }): string =>
  approvalSuffix(request.title) || approvalSuffix(request.stepId)

/**
 * The variables that answer one request, first match wins: its own
 * (`EFFECT_CI_APPROVAL_SHIP_IT`), then its step's (`EFFECT_CI_APPROVAL_DEPLOY`, what
 * a host that remembers decisions by step sets).
 */
export const approvalEnvironmentNames = (request: { readonly stepId: string; readonly title: string }): ReadonlyArray<string> =>
  [...new Set([`EFFECT_CI_APPROVAL_${approvalId(request)}`, approvalEnvironmentName(request.stepId)])]

/**
 * What a host's step decision is bound to: the request key (`ApprovalRuntimeRequest.key`, a hash
 * of every field) of the request it showed the approver. A rerun whose request differs is not
 * answered by that decision: it asks again (`EFFECT_CI_APPROVED_REQUEST_DEPLOY=<key>,<key>`).
 */
export const approvedRequestEnvironmentName = (stepId: string): string => `${approvedRequestPrefix}${approvalSuffix(stepId)}`
/** In a host check's command: a person just approved it. */
export const approvedRequestPrefix = "EFFECT_CI_APPROVED_REQUEST_"

/** Requests a hosted run told the host about: it goes on once they are answered. No failure, so nothing is rolled back. */
export const hostedApprovals = new WeakSet<object>()
/** The stderr line a hosted workspace run writes when it stops for approval. */
export const approvalRequestMarker = "::effect-ci-approval-request::"
/** After the request: the rollbacks of what passed before it, in order. The host runs them if the answer is no. */
export const approvalUndoMarker = "::effect-ci-approval-undo::"
export const undoVariable = "EFFECT_CI_UNDO"

/** The `git push` progress line a host writes when the pushed run waits for
 * approval; `effect-ci push` reads it to ask in the terminal. */
export const pushApprovalMarker = "::effect-ci-push-approval::"
/** The host's line that one of those was answered: its `url`, and what to say (`answeredLine`). */
export const pushAnsweredMarker = "::effect-ci-push-answered::"
/** A yes, and who gave it. A no needs no line: its step's own says `rejected by <who>`. */
export const answeredLine = (title: string, actor: string): string => `Approved by ${actor}: ${title}`.replace(/[\r\n]+/g, " ")

/** The one question a command answers: this request, of this run. Another run of the same commit may ask the same, or something else. */
export const questionCode = (run: string, requestId: string): string => createHash("sha256").update(`${run}\n${requestId}`).digest("hex").slice(0, 6)

/** What a push that can't ask says to who reads it, mostly an agent: a person decides, and how to pass on their answer. */
export const answerLines = (asked: Asked): ReadonlyArray<string> => [
  "🤖 A person decides: ask them, and don't answer for them.",
  `   Only after their yes: ${answerCommand("approve", asked)}   (their no: ${answerCommand("reject", asked)})`,
  "   Keep this push running in the background: it shows how the run goes on. If it stops, the run still waits, up to 7 days.",
]

/** A question a hosted run asked, read from the run's events. */
export interface RunQuestion {
  readonly requestId: string
  readonly stepId: string
  readonly title: string
  /** The host's release that asked it. */
  readonly release?: string
  /** When its answer came. Without one it still waits, unless the run ended. */
  readonly answeredAt?: number
  readonly answer?: { readonly decision: "approved" | "rejected"; readonly actor: string }
}
/** Every question in a run's events, in the order they were asked (github-cloudflare's approval handler asks them). */
export const runQuestions = (events: Iterable<{ readonly type?: string; readonly stepName?: unknown; readonly timestamp?: number; readonly output?: unknown }>): ReadonlyArray<RunQuestion> => {
  const questions = new Map<string, RunQuestion>()
  for (const { type, stepName, timestamp, output } of events) {
    if (typeof stepName !== "string") continue
    // After `<image>:` in a project's own image.
    const [, asked, name] = /^(?:(?!approval:)[^:["]+:)?approval:(request:|answered:)?(.+?)(?: \(wait \d+\))?-\d+$/.exec(stepName) ?? []
    if (name === undefined) continue
    if (asked) {
      if (type !== "step_completed") continue
      let value = output
      if (typeof value === "string") { try { value = JSON.parse(value) } catch { continue } }
      if (asked === "answered:") {
        const { requestId, decision, actor } = (value as { answered?: { readonly requestId?: unknown; readonly decision?: unknown; readonly actor?: unknown } } | null)?.answered ?? {}, question = questions.get(name)
        if (question?.requestId === requestId && (decision === "approved" || decision === "rejected") && typeof actor === "string")
          questions.set(name, { ...question!, answeredAt: question!.answeredAt ?? timestamp ?? 0, answer: { decision, actor } })
        continue
      }
      const { requestId, stepId, title, release } = (value as { approval?: Partial<Record<keyof RunQuestion, unknown>> } | null)?.approval ?? {}
      if (typeof requestId !== "string" || typeof stepId !== "string" || typeof title !== "string") continue
      questions.set(name, { requestId, stepId, title: title.replace(/[\r\n]+/g, " "), ...(typeof release === "string" ? { release } : {}) })
      continue
    }
    const question = questions.get(name)
    if (!question) continue
    // Something unclear ends a wait too: then another one starts, and it is open again.
    const { answeredAt: _, ...open } = question
    if (type === "wait_started") questions.set(name, open)
    if (type === "wait_completed") questions.set(name, { ...open, answeredAt: timestamp ?? 0 })
  }
  return [...questions.values()]
}

/** The names of the host images a run builds, each cut from a SHA-256: a project's `CI.image`, and its
 * dependency image. Who makes a name and who recognizes one (`isHostImageName`) both read them here. */
const hostImageDigits = { image: 12, dependencies: 40 } as const
export type HostImageKind = keyof typeof hostImageDigits
export const hostImageName = (kind: HostImageKind, sha256: string): string => `${kind}-${sha256.slice(0, hostImageDigits[kind])}`
export const isHostImageName = (kind: HostImageKind, value: unknown): value is string =>
  typeof value === "string" && new RegExp(`^${kind}-[0-9a-f]{${hostImageDigits[kind]}}$`).test(value)

/** The host image name for a Dockerfile: from what the image is built from, so
 * the host's deploy (which finds every `CI.image` in a project's workflows) and
 * the run agree without configuration. With `context` (the Dockerfile's
 * directory, the build context), the files its `COPY`/`ADD` read count too:
 * change `pnpm-lock.yaml` and a Dockerfile that copies it names a new image.
 * A Dockerfile that copies nothing keeps its Dockerfile-only name. */
export const imageName = (dockerfile: string | Uint8Array, context?: string): string => {
  const hash = createHash("sha256").update(dockerfile)
  const inputs = context === undefined ? [] :
    imageInputs(typeof dockerfile === "string" ? dockerfile : new TextDecoder().decode(dockerfile), context)
  for (const [path, content] of inputs)
    hash.update(`\0${path}\0${content === undefined ? "missing" : createHash("sha256").update(content).digest("hex")}`)
  return hostImageName("image", hash.digest("hex"))
}

/** The image name for the Dockerfile at `path`, built with its directory as the context. */
export const dockerfileImageName = (path: string): string => imageName(readFileSync(path), dirname(path))

export class ImageRequiredError extends Error {
  readonly _tag = "ImageRequiredError"
  readonly image: string
  /** The step that asks, when the whole workflow doesn't. */
  readonly step: string | undefined

  /** `dockerfile` is relative to the project: a host that lacks the image
   * builds it from the run's own checkout. */
  constructor(dockerfile: string, image: string, current: string, step?: string) {
    super(`CI_IMAGE_REQUIRED: this workflow runs in the host's "${image}" image (${dockerfile}), not "${current}"`)
    this.image = image
    this.step = step
  }
}

/**
 * Package-manager caches under `.effect-ci/cache`, which remote runners persist between runs.
 * Remote runners set these on every command, relative to its directory, so a plain
 * `npm ci` or `pnpm install` reuses the downloads. Local commands keep the user's caches.
 */
export const packageCacheEnvironment: Readonly<Record<string, string>> = {
  npm_config_cache: ".effect-ci/cache/npm",
  npm_config_store_dir: ".effect-ci/cache/pnpm",
  pnpm_config_store_dir: ".effect-ci/cache/pnpm",
  YARN_CACHE_FOLDER: ".effect-ci/cache/yarn",
  BUN_INSTALL_CACHE_DIR: ".effect-ci/cache/bun",
}

/** The same for every step, install and plan on every host. A change here is a new image, and runs every check again. */
export const constantEnvironment: Readonly<Record<string, string>> = {
  CI: "true", LANG: "C.UTF-8", TZ: "UTC", TERM: "dumb",
  // Who every host runs a project's commands as (uid 1000), in the variables GitHub's machines set. HOME is the image's.
  USER: "node", LOGNAME: "node", SHELL: "/bin/bash",
  // Some tools ask Git for the commit to send it: a check that reads the commit would run again on every one.
  DO_NOT_TRACK: "1", ALCHEMY_TELEMETRY_DISABLED: "1",
  ...packageCacheEnvironment,
}

/**
 * The `effect-ci-trace` binary that caches local commands by the files they touch (see trace.ts).
 * Undefined turns tracing off. The CLI provides it for local runs.
 */
export const TraceBinary = Context.Reference<() => string | undefined>(
  "@effect-ci/TraceBinary",
  { defaultValue: () => () => undefined },
)

/**
 * The project folder whose `.effect-ci/cache` keeps replayable steps (see step-replay.ts).
 * Undefined turns step replay off. The CLI provides it for local runs.
 */
export const StepCacheRoot = Context.Reference<() => string | undefined>(
  "@effect-ci/StepCacheRoot",
  { defaultValue: () => () => undefined },
)

/**
 * The workflow file whose module graph keys every replayable step (see step-replay.ts). Undefined
 * turns step replay off. The CLI provides it for local runs.
 */
export const WorkflowModule = Context.Reference<() => string | undefined>(
  "@effect-ci/WorkflowModule",
  { defaultValue: () => () => undefined },
)

/** What a run will do and ask, as far as it is known without running any of its code, for its notifiers. The CLI, which can parse the workflow's files, provides it. */
export const ReadStepsAhead = Context.Reference<(event: Event) => ReadonlyArray<StepAhead> | undefined>("@effect-ci/ReadStepsAhead", { defaultValue: () => () => undefined })

/** A step whose files a host keeps from an earlier run (kept-build.ts). `open` puts them in the checkout and returns what it and the steps it
 * used returned. Without `open` it runs. `sameVariables`: no code but the loading of ci.ts set one. `said`: which of the two, and why. The CLI provides it. */
export interface BroughtStep { readonly id: string; readonly said: string; readonly open?: () => ReadonlyMap<string, unknown>; readonly sameVariables?: () => boolean }
export const Brought = Context.Reference<BroughtStep | undefined>("@effect-ci/Brought", { defaultValue: () => undefined })

/**
 * Why a step can't be reused for a variable: its source uses one the workflow's code changes while it runs,
 * such as one another step sets. The step isn't reused: what it would hold isn't known, and a reused step sets nothing.
 * The CLI, which can parse the workflow's files, provides it.
 */
export const ChangedVariable = Context.Reference<(source: string) => string | undefined>(
  "@effect-ci/ChangedVariable",
  { defaultValue: () => () => undefined },
)

/**
 * Whether the host can run `vp` in a workspace. When it can, `workspace.exec` runs a
 * package.json script such as `pnpm lint` through Vite+. The CLI enables it for local workspaces where `vp` resolves.
 */
export const VitePlusAvailable = Context.Reference<(workspace: Workspace) => boolean>(
  "@effect-ci/VitePlusAvailable",
  { defaultValue: () => () => false },
)

export const matchesCondition = (
  condition: Condition,
  event: Event,
): boolean => {
  const ref = event.ref
  switch (condition._tag) {
    case "event":
      return condition.oneOf.includes(event._tag) || (event._tag === "Other" && condition.oneOf.includes(event.name))
    case "ref":
      return ref !== undefined && condition.oneOf.includes(ref)
    case "all":
      return condition.conditions.every((child) => matchesCondition(child, event))
    case "any":
      return condition.conditions.some((child) => matchesCondition(child, event))
    case "not":
      return !matchesCondition(condition.condition, event)
  }
}

/** Where a host reads which variables a check read (`readVariables`): set only by the host, for its own CLI. */
export const hostVariablesName = "EFFECT_CI_HOST_VARIABLES"

/** The name of every plain variable this process's steps read. Shared by every loaded copy of the SDK. */
export const readVariables: Set<string> = ((globalThis as { [key: symbol]: unknown })[Symbol.for("effect-ci/readVariables")] ??= new Set()) as Set<string>

/** Where a host reads what ran inside its `ci run` and when (`recordCall`): set only by the host, for its own CLI. */
export const callsName = "EFFECT_CI_CALLS"
/** The memory the Container of a host's check started with, in MiB. The host only says it to its CLI: it is no input of a check. */
export const containerMemoryName = "EFFECT_CI_CONTAINER_MIB"
/** What a host's CLI says when it has to look at the checkout under its own trace (folder-look.ts). Tests fail on it. */
export const noHelper = "effect-ci: folder-look-main.js is missing beside the CLI, so this check counts every file as read and runs again after any change. Install effect-ci again"
/** Why a step ran instead of being reused, as the reuse decision itself found it: the first thing that differed. */
export type Why =
  /** The first is the one that decided. `fileCount`: how many changed, once the step's own record says so. */
  | { readonly reason: "inputs-changed"; readonly files: ReadonlyArray<string>; readonly fileCount?: number }
  /** What `step` gave it is another value now. */
  | { readonly reason: "dependency-ran"; readonly step: string }
  /** A field of the event, by name. */
  | { readonly reason: "setting-changed"; readonly name: string }
  /** No pass of this step, with this code and these settings, is kept. */
  | { readonly reason: "no-earlier-pass" }
  | { readonly reason: "not-reusable"; readonly name: string }
  /** `name`: what for, where effect-ci itself runs it every time. */
  | { readonly reason: "always"; readonly name?: string }
const calls = ((globalThis as { [key: symbol]: unknown })[Symbol.for("effect-ci/calls")] ??= {}) as { write?: (line: string) => void; why?: (stepId: string, why: Why) => void; notKept?: (stepId: string, reason: string) => void }
/** Beside a file the host already reads them from. */
export const recordCalls = (write: (line: string) => void) => { const before = calls.write; calls.write = before ? line => { before(line); write(line) } : write }
/** One command of a script, as it is written there. Without a time: too short to be seen, never started, or not told apart. */
export interface ScriptPart { readonly name: string; readonly start?: number; readonly end?: number }
/** What a call's command runs: the script's text, the file it is in (none: the command itself is the script), and its commands, if there are several. */
export interface CallScript { readonly text: string; readonly file?: string; readonly parts?: ReadonlyArray<ScriptPart> }
/** A task another tool ran, as Turborepo does, and how it ended. `of`: how many there are, as a long list is cut. */
export interface CallTask { readonly id: string; readonly result: "passed" | "failed" | "reused" | "not run"; readonly of: number }
/** Whether anyone reads the calls: following a command's processes is only for them. */
export const callsRead = () => calls.write !== undefined
/** One call's name, time and step, never its output. `name` and `script` hold no secret: the caller has redacted them. */
export const recordCall = (name: string, start: number, end = Date.now(), stepId?: string, script?: CallScript, task?: CallTask) => { calls.write?.(`${JSON.stringify([name, Math.round(start), Math.round(end), ...(stepId === undefined ? [] : [stepId]), ...(script && stepId !== undefined ? [script] : task ? [null] : []), ...(task ? [task] : [])])}\n`) }
export const recordWhys = (why: (stepId: string, why: Why) => void) => { calls.why = why }
export const recordWhy = (stepId: string, why: Why) => { calls.why?.(stepId, why) }
/** A step passed and its pass can't be reused: why, for the next run that asks. */
export const recordNotKepts = (notKept: (stepId: string, reason: string) => void) => { calls.notKept = notKept }
/** Why a step's pass isn't kept for the next run; "" when that isn't certain. */
export const recordNotKept = (stepId: string, reason: string) => { calls.notKept?.(stepId, reason) }
/** On a host a step gets this instead of the secret's value (apps/effect-ci/src/secret-proxy.ts `secretPlaceholder`). */
const placeholderOf = (value: string): string | undefined => /^effect-ci-secret-(\w+)-end$/.exec(value)?.[1]
/** `files` hold the placeholder of a secret, where a reader may expect its value. A fact, not a failure: an `.npmrc` works like that. */
export const placeholderNote = (value: string, files: ReadonlyArray<string>): string | undefined => {
  const name = placeholderOf(value), more = files.length - 2
  if (name === undefined || !files.length) return undefined
  const shown = files.slice(0, 2).map(file => file.replace(/\s+/g, " ")).join(more > 0 ? ", " : " and ")
  return `⚠ ${shown}${more > 0 ? ` and ${more} more` : ""} ${files.length > 1 ? "contain" : "contains"} the placeholder of ${name}, not its value. ` +
    "If this ends up in the browser, it isn't a secret: put the value in a file of the project, such as .env.production, or write it in the command."
}
/** Those notes, in what a check printed: for people only, as any command can print one. */
export const placeholderNotes = (printed: string): ReadonlyArray<string> =>
  [...new Set([...printed.matchAll(/⚠ (.*?contains? the placeholder of \w+, not its value\..*)/g)].map(([, note]) => note!.slice(0, 500)))].slice(0, 10)

/** Whether `CI.run` prints its plan when it ends. The CLI prints a run's waterfall instead. */
export const PrintsPlan = Context.Reference<boolean>("@effect-ci/PrintsPlan", { defaultValue: () => true })

/** What the commands run on, asked before the first one that really runs in `cwd`. Unset: nobody says it (a Worker, which runs none itself). */
export const MachineProfile = Context.Reference<((cwd: string) => Promise<string>) | undefined>("@effect-ci/MachineProfile", { defaultValue: () => undefined })
/** The call that carries it to whoever reads a run's calls: a host's push, its run page and `ci profile`. */
export const machineCall = "machine: "

/** In a Container that started from its host's fallback image, not the one the host chose: nothing it
 * runs may be reused as if it ran there. */
export const otherImageFile = "/tmp/effect-ci-other-image"

/** Beside the install's trace on a host (`EFFECT_CI_INSTALL_TRACE`): the install its Container has, and the folder it is
 * for, while no command has run since. */
export const hostInstallName = ".effect-ci-installed"

/** What a run says, once, when the tracer can't start: on an older glibc than it was built for, or on
 * musl. Every command runs without it, and nothing that ran so is reused. */
export const tracerCannotStart = "the tracer can't start in this image"

/** In a host check's command: a command it runs can't run under a tracer (`trace: false`), so the
 * host runs the check untraced (packages/cloudflare branch-supersede.ts). */
export const untracedCheckMarker = "EFFECT_CI_UNTRACED_CHECK=1"

/** In the host's plan command: a later run may use what it answered, but where it was already asked for, it runs. */
export const planCheckMarker = "EFFECT_CI_PLAN_CHECK=1"

/** In a host check's command: it runs a `CI.always` step, so no pass ever stands in for it. */
export const alwaysCheckMarker = "EFFECT_CI_ALWAYS_CHECK=1"

/** In a host check's command, after `alwaysCheckMarker`: which step makes it run every time, for people. */
export const alwaysCheckWhy = "EFFECT_CI_ALWAYS_WHY="

/** In a host check's command: the file its host wrote what the run's questions answered to, by step id. Those steps
 * don't run again there: they return it. */
export const answersVariable = "EFFECT_CI_ANSWERS"
/** In a question's own command: the file its host reads the step's answer from (`Answer`). */
export const answerVariable = "EFFECT_CI_ANSWER"

/** Lines of a host check's command for its Container's Object: a hash of all its commands, when a later run may use the files it writes,
 * and the check it starts with, whose files may be brought (`brought`). */
export const keptWorkMark = "# effect-ci keeps "
export const broughtMark = "# effect-ci brings "
/** What the CLI is told of that step, as JSON: `path`, the packed files, and `said`, where they come from; or `no`, why it runs. */
export const broughtVariable = "EFFECT_CI_BROUGHT"

/** In a host check's command: it asks for an approval, or waits for a check that does. What a person says yes to
 * in the merge queue runs, though it ran on the branch. */
export const approvalCheckMarker = "EFFECT_CI_APPROVAL_CHECK=1"
/** In a host check's command: it waits for a check that is given a secret, which may have shipped something that this one looks at. */
export const afterSecretsMarker = "EFFECT_CI_AFTER_SECRETS=1"

/** Workflows built by CI.workflow, which the CLI runs by their export name. */
export const workflowDefinitions = new WeakSet<object>()

/** The notifier layers each workflow was given with `CI.provide`. */
export const workflowNotifiers = new WeakMap<object, ReadonlyArray<NotifierLayer>>()

/** The channel of a workflow's `Slack.layer`. A host posts its questions there itself: its steps have no token. */
export const slackChannelOf = (workflow: Workflow<unknown>): string | undefined =>
  notifiersOf(workflow).map(layer => (layer as NotifierLayer & { readonly [slackChannel]?: string })[slackChannel]).find(Boolean)
export const notifiersOf = (workflow: Workflow<unknown>): ReadonlyArray<NotifierLayer> =>
  workflowNotifiers.get(workflow) ?? []

export const isWorkflow = (value: unknown): value is Workflow<unknown> =>
  typeof value === "object" && value !== null && workflowDefinitions.has(value)

/** Identifies steps exported as direct CLI targets. */
export const isStep = (value: unknown): value is Effect.Effect<unknown, unknown, any> =>
  typeof value === "object" && value !== null && stepDefinitions.has(value)

/** Surely no workflow: an Effect such as a step or `CI.all([…])`, a function or a list. Another object may be one
 * made by another copy of the SDK. */
export const surelyNoWorkflow = (value: unknown): boolean =>
  typeof value === "function" || Array.isArray(value) || Effect.isEffect(value)

/** What a ci.ts whose default export isn't a workflow should have: `export default build` is an easy mistake. */
export const notAWorkflow = (path: string, module: Readonly<Record<string, unknown>>): string => {
  const step = isStep(module.default) ? module.default : undefined
  const name = step && Object.keys(module).find((key) => key !== "default" && module[key] === step)
  const id = step && stepIdOf(step)
  return `${path} must default-export a workflow, which says when it runs:\n\n  export default CI.on(["Push"], ${name ?? (id ? `CI.step(${JSON.stringify(id)}, …)` : "…")})\n`
}

/** The id of a step `isStep` recognizes. */
export const stepIdOf = (step: object): string | undefined => stepDefinitions.get(step)?.id

/** Identifies action factories exported as direct CLI targets. */

export const formatCondition = (condition: Condition): string => {
  switch (condition._tag) {
    case "event":
      return `event in [${condition.oneOf.join(", ")}]`
    case "ref":
      return `ref in [${condition.oneOf.join(", ")}]`
    case "all":
      return condition.conditions.map(formatCondition).join(" and ")
    case "any":
      return `(${condition.conditions.map(formatCondition).join(" or ")})`
    case "not":
      return `not (${formatCondition(condition.condition)})`
  }
}

export interface ApprovalReplayInput {
  /** The step that asked, or the workflow id for an approval in a workflow body. */
  readonly stepId: string
  readonly approval: { readonly id: string; readonly key: string; readonly request: ApprovalRequest }
  /** The enclosing step's (or workflow body's) source, when the runner knows it. */
  readonly source: string | undefined
  /** Every node before the approval when it was asked: dependencies, the step's own work so far, earlier approvals. */
  readonly upstream: ReadonlyArray<{ readonly id: string; readonly status: PlanNode["status"] }>
  readonly force: boolean
  readonly event: Event
}

/**
 * Decides whether an approval replays an earlier one. The default always asks.
 * `approved` is called only after an approval, never a refusal or an unavailable handler, and `did`
 * once the run ended, with what it did after an approval that was given or replayed.
 */
export const ApprovalReplay = Context.Reference<{
  readonly decide: (input: ApprovalReplayInput) => Effect.Effect<"replay" | "ask">
  readonly approved: (input: ApprovalReplayInput) => Effect.Effect<void>
  readonly did?: (input: ApprovalReplayInput, work: StepReplay.ApprovedWork) => Effect.Effect<void>
}>("@effect-ci/ApprovalReplay", {
  defaultValue: () => ({ decide: () => Effect.succeed("ask" as const), approved: () => Effect.void }),
})

/** Effect CI's state folder, created whole before a run, so no command sees it appear (see trace.ts). */
export const ensureStateDirectory = (root: string): void => Trace.ensureStateDirectory(Trace.cacheRoot(root))

/**
 * A local run's approval replay (see step-replay.ts): an approval replays when the run isn't
 * forced, every node before it replayed (or was verified from cache) and the same approval, asked
 * by the same source in the same workflow and keyed variables, was approved before for what would ship now.
 */
export const localApprovalReplay = (root: string, workflowFile: string): typeof ApprovalReplay.Service => {
  const store = StepReplay.approvalStore(Trace.cacheRoot(root), workflowFile)
  const identity = (input: ApprovalReplayInput) => ({ id: input.approval.id, key: input.approval.key, source: input.source })
  return {
    decide: input => Effect.sync(() =>
      !input.force && input.upstream.every(({ status }) => status === "reused" || status === "verified") && store.approved(identity(input), input.event)
        ? "replay" as const
        : "ask" as const),
    approved: input => Effect.sync(() => store.remember(identity(input), input.event)),
    did: (input, work) => Effect.sync(() => store.did(identity(input), work)),
  }
}

/** One part of a step: work, or an approval the step waits for. */
export type PlanSegment =
  | { readonly kind: "work"; readonly id: string; readonly label: string; readonly commands: ReadonlyArray<PlannedCommand> }
  | { readonly kind: "approval"; readonly id: string; readonly approval: PlanApproval }

/**
 * Every approval splits its step: the work before it, the approval, then the
 * rest. Work before an approval is its own part only when it ran commands. The
 * last part keeps the step's id, so whatever depends on the step waits for it.
 * A workflow-body approval has no work of its own: its approval is the last part.
 * The first approval is always "<step> approval", so adding a later one renames nothing.
 * Work before an approval reads "<step> before <title>", but its id ends with the
 * approval's request id or position, so two approvals with one title stay apart.
 */
export const planSegments = (node: PlanNode): ReadonlyArray<PlanSegment> => {
  const approvals = node.approvals ?? []
  const segments: Array<PlanSegment> = []
  let cursor = 0
  approvals.forEach((approval, index) => {
    if (approval.after > cursor) {
      const suffix = approval.id.slice(approval.id.lastIndexOf(`:${node.id}:`) + node.id.length + 2)
      segments.push({
        kind: "work",
        id: `${node.id} before ${suffix}`,
        label: `${node.id} before ${approval.title}`,
        commands: node.commands.slice(cursor, approval.after),
      })
    }
    const id = node.kind === "approval" ? node.id : index === 0 ? `${node.id} approval` : `${node.id} approval ${index + 1}`
    segments.push({ kind: "approval", id, approval })
    cursor = approval.after
  })
  if (node.kind !== "approval" || cursor < node.commands.length) {
    segments.push({ kind: "work", id: node.id, label: node.id, commands: node.commands.slice(cursor) })
  }
  return segments
}

const statusSymbol = (status: PlanNode["status"]) => status === "complete" || status === "reused"
  ? "✓"
  : status === "verified"
  ? "◆"
  : status === "warning"
  ? "⚠"
  : status === "failed"
  ? "×"
  : status === "skipped"
  ? "–"
  : "○"

/** It ran nothing but Vite+ tasks, and Vite+ took all of them from its cache. */
export const toolReused = (status: PlanNode["status"], tasks: PlanNode["tasks"]): boolean =>
  status === "complete" && !!tasks && tasks.reused === tasks.total && !tasks.otherCommands

/** What a step's summary line says it reused: the whole step, or some of the Vite+ tasks it ran. */
const reusedWork = ({ status, tasks }: PlanNode): string =>
  status === "reused" || toolReused(status, tasks) ? " ⚡ reused"
    : status === "complete" && tasks?.reused ? ` ⚡ ${tasks.reused} of ${tasks.total} Vite+ tasks reused` : ""

/** Said once, below a run on a person's machine that reused anything: reuse is best effort there, and nobody answers for it. */
export const forceHint = (steps: ReadonlyArray<{ readonly status: string; readonly tasks?: { readonly reused: number } }>): string =>
  Trace.bestEffort() && steps.some(({ status, tasks }) => status === "reused" || tasks?.reused) ? "\n\nLooks stale? --force runs everything again" : ""

export const formatPlan = (plan: WorkflowPlan): string => {
  const lines = [
    `CI ${plan.mode === "plan" ? "plan" : "execution summary"}: ${plan.workflowId}`,
    `Environment: ${plan.environment}`,
    "",
  ]

  // A workflow-body approval gates what follows it: "if approved", not "after <approval>".
  const gates = new Set(plan.nodes.filter((node) => node.kind === "approval").map((node) => node.id))
  for (const node of plan.nodes) {
    const ordered = node.after.filter((id) => !gates.has(id))
    const required = node.dependencies.filter((id) => !gates.has(id))
    const gated = ordered.length + required.length < node.after.length + node.dependencies.length ? " if approved" : ""
    const after = `${ordered.length > 0 ? ` after ${ordered.join(", ")}` : ""}${gated}`
    const dependencies = required.length > 0
      ? ` depends on ${required.join(", ")}`
      : ""
    const optional = node.optional ? " (optional)" : ""
    const rollback = node.rollbackFor
      ? ` rolls back ${node.rollbackFor}`
      : ""
    const status = statusSymbol(node.status)
    const segments = planSegments(node)
    const final = segments.at(-1)!
    segments.forEach((segment, index) => {
      const previous = segments[index - 1]
      const entry = previous ? ` depends on ${previous.kind === "work" ? previous.label : previous.id}` : `${dependencies}${after}`
      if (segment.kind === "approval") {
        const { title, status: answer } = segment.approval
        lines.push(answer === "reused"
          ? `✓ ${title} ⚡ previously approved${entry}`
          : `${answer === "approved" ? "✓" : answer === "rejected" ? "×" : "⏸"} ${title}${entry}`)
      } else {
        const gate = previous?.kind === "approval" ? " if approved" : previous ? entry : `${dependencies}${after}`
        // Only the continuation can replay: work before an approval always runs.
        const cached = segment === final ? reusedWork(node) : ""
        lines.push(`${status} ${segment.label}${cached}${gate}${segment === final ? `${rollback}${optional}` : ""}`)
      }
      if (segment === final && node.condition) {
        lines.push(`  if: ${formatCondition(node.condition)}`)
      }
      if (plan.mode === "plan" && segment === final) {
        if (node.always) lines.push("  always runs")
        if (node.secrets.length > 0) {
          lines.push(`  secrets: ${node.secrets.join(", ")}`)
        }
        for (const artifact of node.artifacts) {
          lines.push(
            `  artifact ${artifact.direction}: ${artifact.name} (${artifact.paths.join(", ")})`,
          )
        }
      }
      if (plan.mode === "plan" && segment.kind === "work") {
        for (const entry of segment.commands) {
          // A command in the directory you ran from needs no cwd line; any other shows its path from here.
          const cwd = relative(process.cwd(), entry.cwd)
          // `web#build` names its package.
          lines.push(`  $ ${entry.command}`, ...(cwd && node.tool !== "turborepo" ? [`    cwd: ${cwd}`] : []))
        }
      }
    })
  }
  if (plan.mode === "plan" && !onHost() && plan.nodes.some((node) => node.tool === "turborepo"))
    lines.push("", "On a push, Turborepo's tasks are one check on one machine: each one's result shows when it ends")

  return lines.join("\n")
}

/** Smallest and largest memory a Container may be asked for with, in MiB. */
export const memoryLimits = { min: 1024, max: 12288 } as const

/** `memory` in MiB, within `memoryLimits`. */
export const memoryMib = (memory: `${number} GiB`): number => {
  const match = /^(\d+(?:\.\d+)?) GiB$/.exec(memory)
  if (!match) throw new Error(`memory must look like "4 GiB", not ${JSON.stringify(memory)}`)
  return Math.min(memoryLimits.max, Math.max(memoryLimits.min, Math.round(Number(match[1]) * 1024)))
}

/** How often a plan here gave the project's code an answer only a run knows: a question asked after one may not be what a run
 * would ask. Only counts up, so plans at the same time can only make each other more careful. */
export const planGuesses = { count: 0 }

/** effect-ci's own lookup, as for a lockfile: what the project's code gets doesn't tell it. */
export const OwnLookup = Context.Reference<boolean>("@effect-ci/OwnLookup", { defaultValue: () => false })

export const lockfileNames = {
  npm: ["package-lock.json", "npm-shrinkwrap.json"],
  pnpm: ["pnpm-lock.yaml"],
  yarn: ["yarn.lock"],
  bun: ["bun.lock", "bun.lockb"],
} as const

/** A package.json that names no dependency, workspace or install script, without a lockfile: there is nothing to install, so nothing
 * has to say which package manager would. */
export const installsNothing = (workspace: Pick<Workspace, "readFile" | "exists">): ReturnType<Workspace["exists"]> => Effect.gen(function* () {
  const manifest = JSON.parse((yield* workspace.readFile("package.json")) ?? "{}") as Record<string, object | undefined>
  if (["dependencies", "devDependencies", "optionalDependencies", "peerDependencies", "workspaces"].some(field => Object.keys(manifest[field] ?? {}).length)) return false
  if (["preinstall", "install", "postinstall", "prepare"].some(name => Object.hasOwn(manifest.scripts ?? {}, name))) return false
  for (const file of [...Object.values(lockfileNames).flat(), "pnpm-workspace.yaml"]) if (yield* workspace.exists(file)) return false
  return true
}).pipe(Effect.provideService(OwnLookup, true))
