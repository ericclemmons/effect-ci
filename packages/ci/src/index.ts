import { execFile, execFileSync, spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { appendFileSync, constants as fsConstants, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, isAbsolute, join, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { isDeepStrictEqual, promisify, stripVTControlCharacters } from "node:util"
import * as Cache from "effect/Cache"
import * as Cause from "effect/Cause"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { dual } from "effect/Function"
import * as Result from "effect/Result"
import { coordinate, groupName, StepCanceled, type StepConcurrency, type StepCoordinator } from "./step-concurrency.ts"
export { makeStepCoordinator, StepCanceled, type GroupRunState, type StepConcurrency, type StepCoordinator } from "./step-concurrency.ts"
import * as Exit from "effect/Exit"
import * as Redacted from "effect/Redacted"
import * as Schedule from "effect/Schedule"
import type * as Schema from "effect/Schema"
import * as Semaphore from "effect/Semaphore"
import { folderFiles, type FolderRecord } from "./folder-files.ts"
import { askHelper, makeLook } from "./folder-look.ts"
import { checkReads, checkUses, FolderTurns, firstTurns, inTurn, noteCommand, noteHostInstall, noteWrites, whileOthersWait } from "./folder-turns.ts"
import * as Supersede from "./supersede.ts"
import * as Trace from "./trace.ts"
import { cameFrom, captured, giveObject, giveWorkspace, madeWorkspace, sameWorkspace } from "./workspace-holders.ts"
import * as Context from "effect/Context"
import * as Deferred from "effect/Deferred"
import * as Fiber from "effect/Fiber"
import { onCodeUse } from "./workflow-code.ts"
import { setsOutside } from "./sets-outside.ts"
import type { RuntimeObservers } from "./observers.ts"
import { pipeArguments, type Pipeable } from "effect/Pipeable"
import { makeNotifiers, type NotifierLayer } from "./notify.ts"
import { isOwnQuestion } from "./slack-card.ts"
import type { ApprovalLinks } from "./approval-links.ts"
import { given as ownService, Given, givenSteps, startsBody } from "./given-services.ts"
import { boundedCommandOutput, namesFailure, plainText, type CommandDiagnostics } from "./command-diagnostics.ts"
import {
  exportNames, ChecksAsked, PlanLimit, StepReached, StepsAsked, StepServices, StepsNeeded, stepDefinitions, pipedSteps, loadedSteps, workflowDefinitions, workflowRoutes, workflowNotifiers, notifiersOf, hostedApprovals, CommandCheckpointError, CommandExecutionError,
  formatPlan, dockerfileImageName, hostInstallName, ImageRequiredError, installsNothing, LimitAroundStep, lockfileNames, matchesCondition, OwnLookup, planGuesses, ReadStepsAhead, Brought, planRerun,
  ChangedVariable, StepCacheRoot, TraceBinary, tracerCannotStart, VitePlusAvailable, WorkflowModule, WorkflowPlanError, ApprovalReplay, type ApprovalReplayInput,
  memoryMib, containerMemoryName, undoVariable, MachineProfile, machineCall, PrintsPlan, callsRead, placeholderNote, type CallScript, type CallTask, recordCall, recordNotKept, recordWhy, toolReused, type Why,
  noHelper,
} from "./internal.ts"
import * as StepReplay from "./step-replay.ts"
import { makeSourceQueries, type SourceComparison, type SourceChanges, type SourceQueries } from "./source-changes.ts"
import { makeDemandOrder } from "./demand-order.ts"
import { differ, givenUnlike, notesLooked, servicesIn, withServices, type Provided, type Services } from "./provided.ts"
import { CheckFailed, checkFailed, failedAsOne, planChecks, settled, type Gate, type PlanChecks, unlooked, withQuestions } from "./plan-checks.ts"
import { makeWaits, Waiting } from "./waits.ts"
import { Event, type EventTag } from "./event.ts"
import { giveSettings, isSetting, queuesOf, settingsOf, type SettingLayer } from "./merge-queue.ts"
import * as EventInputs from "./event-inputs.ts"
import { pathPatterns } from "./paths.ts"
import { type Answer, askedByCommand, foundAnswers, givenAnswer, givenVariable, onHost, stepEnvironment } from "./step-environment.ts"
import { makeTurboToolchain } from "./turbo.ts"
import { before, commandPrinted, givenAnswers, grantedSecrets, slackChannel, uncached } from "./uncached.ts"
import { readTurboPlan, readTurboSummary, turboCommand, turboGoesOn, turboLines, turboRunFlags, turboRunsFor, type TurboGoals, type TurboRan } from "./turbo-graph.ts"
import { restCommand, scriptOf, type ScriptChain } from "./script-parts.ts"
import { aliasTasks, cacheLog, knownUntraceable, envPattern, nestedTaskReason, onlyTasks, packageScript, planInputs, planTrace, planWhy, plannedTasks, reusedTasks, generatedFile, presentCacheHits, untracedHits, vitePlusOwn } from "./vite-plus.ts"
import { makeStepRenderer, makeStepTimings, type StepRenderer, type StepRenderLayout } from "./step-render.ts"

class WorkflowOperationError extends Error {
  readonly _tag = "WorkflowOperationError"
  static from(cause: unknown): WorkflowOperationError {
    return new WorkflowOperationError(cause instanceof Error ? cause.message : String(cause), { cause })
  }
}

const isTaggedError = (error: unknown): error is Error & { readonly _tag: string } =>
  error instanceof Error && "_tag" in error && typeof error._tag === "string"
export type { SourceComparison, SourceChanges } from "./source-changes.ts"
export { Event, type EventFields, type EventProvider, type EventTag } from "./event.ts"
export { Notifier, notifier, RunEvent, type NotifierLayer, type NotifierService } from "./notify.ts"
export { mergeQueue, protect, type MergeQueueSettings, type SettingLayer } from "./merge-queue.ts"
export type { SourceQueries } from "./source-changes.ts"
export { type RuntimeObservation, type RuntimeObserver, type RuntimeObservers, type ObservationReceipt } from "./observers.ts"
export type { CommandDiagnostics } from "./command-diagnostics.ts"

export type WorkflowDuration =
  | number
  | `${number} ${"second" | "minute" | "hour" | "day" | "week"}${"s" | ""}`

export interface WorkflowStepConfig {
  readonly retries?: {
    readonly limit: number
    readonly delay: WorkflowDuration
    readonly backoff?: "constant" | "linear" | "exponential"
  }
  readonly timeout?: WorkflowDuration
  /**
   * Where a host puts native durability. By default each command is its own
   * checkpoint, and the runtime retries and times the whole body. "step" puts
   * the complete body in one checkpoint, for a body that yields no other step.
   * "command" also gives each command the step's retries and timeout.
   */
  readonly checkpoint?: "step" | "command"
}

export type StepOptions = WorkflowStepConfig

/** How a tool can report what a command read. Vite+ traces the files a task reads with fspy. */
export interface CommandTrace {
  readonly tool: "vite-plus"
  /** The task or package.json script `vp run --cache` ran. */
  readonly task: string
}

export interface ExecOptions {
  readonly [boundEnv]?: CommandBindings
  readonly [declaredEnv]?: Readonly<Record<string, string>>
  /**
   * `false`: the command can't run under effect-ci's tracer, such as a test suite that starts
   * effect-ci or its tracer itself. It runs once, untraced, on every run, and its step never replays.
   */
  readonly trace?: CommandTrace | false
  /** A read-only command that only describes the step, such as a cache dry run.
   * It runs every time and never makes a reused check count as executed. */
  readonly diagnostic?: boolean
  readonly [uncached]?: true
  /** The host's secrets this command is granted, by name (a host program sets it). */
  readonly [grantedSecrets]?: ReadonlyArray<string>
  readonly [givenAnswers]?: Readonly<Record<string, string>>
  readonly [commandPrinted]?: (output: { readonly stdout: string; readonly stderr: string }) => void
  readonly [before]?: CommandBefore
  /** The command a plan shows instead. Set by `workspace.exec` with Vite+. */
  readonly [displayedCommand]?: string
  readonly [vitePlusTasks]?: true
  readonly [hostRan]?: true
}

const displayedCommand: unique symbol = Symbol("effect-ci/displayedCommand")
const vitePlusTasks: unique symbol = Symbol("effect-ci/vitePlusTasks")
/** The host ran this very command before the check started: it counts as reused. */
const hostRan: unique symbol = Symbol("effect-ci/hostRan")
const boundEnv: unique symbol = Symbol("effect-ci/boundEnv")
/** What started the run, for a command whose step declares it: plain text. */
const declaredEnv: unique symbol = Symbol("effect-ci/declaredEnv")
type CommandBindings = ReadonlyMap<string, Redacted.Redacted<string>>
/**
 * A running step attempt's replay: `gate` runs before the step's first own operation and, when
 * the step's last passing run read the same inputs, replays it. The step's traced commands report
 * into `commands`; any other command makes the attempt `uncached`.
 */
interface StepAttemptReplay {
  readonly gate: Effect.Effect<void>
  readonly commands: Array<StepReplay.StepCommand & { readonly at: number }>
  uncached: boolean
  /** Why, when the step's own code did something no record can hold. */
  why: string | undefined
  /** The record it had, when a changed input is why it runs, and that input. */
  before?: { readonly record: StepReplay.StepRecord; readonly changed: string }
  /** Whether the step reached an own operation: a command, CI.env or CI.secret. */
  touched: boolean
  /** At an approval: the work after it is a new segment with its own record. */
  readonly split: () => void
  /** Steps yielded after the gate: a replay doesn't run them, so what they read counts as this step's. */
  readonly later: Set<string>
  /** Its commands and those of the later steps are one script. */
  whole?: true
}

let commandsRun = 0
/** A step's traced command (or a file its code read), numbered so commands of several steps keep their order. */
const ran = (command: StepReplay.StepCommand) => ({ ...command, at: commandsRun++ })

/** Where this run's secrets may be on disk; `interpret` gives each run its own. */
const SecretWrites = Context.Reference<Trace.SecretWrites>("@effect-ci/SecretWrites", { defaultValue: () => Trace.secretWrites() })

const StepEnvironment = Context.Reference<{
  stepId: string
  bindings: Map<string, Redacted.Redacted<string>>
  /** The event variables it declared (`CI.env("GITHUB_REF")`). */
  declared: Map<string, string>
  supported: boolean
  replay?: StepAttemptReplay
} | undefined>("@effect-ci/StepEnvironment", { defaultValue: () => undefined })

type InternalStepOptions = StepOptions

type Body<A, Args extends ReadonlyArray<unknown>> =
  | Effect.Effect<A, any, any>
  | ((...args: Args) =>
      | A
      | Generator<any, A, any>
      | Effect.Effect<A, any, any>
      | Promise<A>)

export type WorkflowBody<A> = Body<A, [context: { readonly event: Event }]> | StepBody<A>

type StepBody<A> = Body<A, []>

interface StepDefinition<A = unknown> {
  /** `CI.always`: runs every time, with no receipt, Vite+ cache or step replay. */
  readonly always?: true
  readonly concurrency?: StepConcurrency
  readonly identity?: object
  readonly id: string
  /** Made while a workflow ran, not when its file loaded: it may hold what the workflow gave it. */
  readonly inline?: true
  /** A command in the workflow: the steps that gave it its workspace. */
  readonly uses?: () => ReadonlyArray<string>
  /** A command of the workflow's own. */
  readonly command?: true
  /** The body's source text and arguments: part of its replay key. Absent: never replayed. */
  readonly source?: string
  /** Its body is an Effect, which has no source text. */
  readonly opaque?: true
  readonly body: Effect.Effect<A, unknown, Runtime | CurrentStep>
  readonly options: InternalStepOptions
  readonly rollback?: {
    readonly id: string
    readonly effect: Effect.Effect<unknown, unknown, any>
  }
}

export interface PlannedCommand {
  readonly command: string
  readonly cwd: string
  /** `false`: the command can't run under a tracer (`trace: false`), so neither can its step. */
  readonly trace?: false
}

/** An approval a step asked for, and where it falls among the step's commands. */
export interface PlanApproval {
  /** Stable request id: `<workflow>:<step>:<request id>`, or its position in the step (1, 2, …). */
  readonly id: string
  /** A digest of the whole request: changes whenever any field of it changes. */
  readonly key: string
  readonly title: string
  readonly summary: string
  /** How many of the step's commands ran before this approval. */
  readonly after: number
  /** `reused` when a matching earlier approval answered it. */
  readonly status: "planned" | "waiting" | "approved" | "rejected" | "reused"
  /** In a plan: code before it learned something only a run knows, so a run may ask something else, or nothing. */
  readonly guessed?: true
}

export interface PlanNode {
  readonly id: string
  readonly after: ReadonlyArray<string>
  readonly dependencies: ReadonlyArray<string>
  readonly commands: ReadonlyArray<PlannedCommand>
  readonly condition?: Condition
  /** Only steps this event skips use it: the condition is theirs. */
  readonly unused?: true
  /** This node runs only after the referenced node exhausts its retry policy. */
  readonly rollbackFor?: string
  /** Each approval splits the step: work before it, the approval, then the rest. */
  readonly approvals?: ReadonlyArray<PlanApproval>
  /** A workflow-body approval: the node is the approval, with no work of its own. */
  readonly kind?: "approval"
  readonly artifacts: ReadonlyArray<{
    readonly direction: "publish" | "restore"
    readonly name: string
    readonly paths: ReadonlyArray<string>
  }>
  readonly optional: boolean
  /** The export name `effect-ci run` runs exactly this step by. Absent when ci.ts doesn't export it. */
  readonly target?: string
  /** Without an export: the very step ci.ts made as it loaded. The workflow added nothing, such as a rollback. */
  readonly loaded?: true
  /** The workflow's code provides Effect services to it: it runs by its id, found in that code. So neither of the two above. */
  readonly provided?: true
  /** The workflow makes it while it runs, so it may hold what an earlier step returned. */
  readonly inline?: true
  /** The workflow asks for it after a step gave it a value only a run knows, so a run may do without it, or do more. Or it gives that value. */
  readonly unsure?: true
  /** What its code sets though it didn't make it (`changed = …`, `Ref.set(shared, …)`): only the process that runs it sees that. */
  readonly sets?: string
  /** `CI.always`: it runs every time. */
  readonly always?: true
  /** It asks for `CI.env("EFFECT_CI_FAILURE")`: which checks of this run failed, and how. */
  readonly failure?: true
  /** The size of its Container on a host (`CI.container`). Absent: the host's own. */
  readonly container?: ContainerSize
  readonly options: InternalStepOptions
  /** Secret names required by the step. Values are never part of the plan. */
  readonly secrets: ReadonlyArray<string>
  readonly status:
    | "planned"
    | "queued"
    | "running"
    | "complete"
    | "reused"
    | "verified"
    | "warning"
    | "failed"
    | "skipped"
  /** The Vite+ tasks it ran, how many of them Vite+ reused, and the other commands it ran. Absent when it ran no task. */
  readonly tasks?: { readonly reused: number; readonly total: number; readonly otherCommands: number }
  /** It has no command, so its code ran although it counts as `reused`: nothing it stands for changed. */
  readonly codeRan?: true
  /** It ran, and did nothing but check out: whoever counts the steps that ran leaves it out. */
  readonly onlyChecksOut?: true
  /** Another tool ran it, as one task of its own run. */
  readonly tool?: "turborepo"
  /** An executed step's wall time, from its first command to its result. Absent when it ran nothing. */
  readonly durationMs?: number
}

export interface WorkflowPlan {
  readonly workflowId: string
  readonly environment: string
  readonly mode: "plan" | "execute"
  readonly nodes: ReadonlyArray<PlanNode>
  /** For a host: what to run each in a Container of its own, given what failed. */
  readonly next?: PlanChecks
}

export interface WorkflowRerunPlan {
  readonly requested: ReadonlyArray<string>
  readonly rerun: ReadonlyArray<string>
  readonly reuse: ReadonlyArray<string>
}

export interface WorkflowAttempt {
  readonly id: string
  readonly number: number
  readonly workflowId: string
  readonly previousAttemptId?: string
  readonly requested: ReadonlyArray<string>
  readonly plan: WorkflowPlan
  readonly outputs: Readonly<Record<string, unknown>>
  readonly conclusion: "success" | "failure"
  readonly startedAt: string
  readonly completedAt: string
  /** On a host, what its steps wrote, when it stopped to ask: the steps after the answer are held to it. */
  readonly files?: FolderRecord
}

export interface WorkflowRerun {
  readonly previous: WorkflowAttempt
  readonly steps: ReadonlyArray<string>
}

export type RuntimeEvent =
  | {
      readonly type: "approval.requested"
      readonly workflowId: string
      readonly stepId: string
      readonly requestId: string
      readonly approval: ApprovalRequest
      /** Signed one-tap answer links, when the host mints them. */
      readonly links?: ApprovalLinks
      readonly timestamp: string
    }
  | {
      readonly type: "approval.resolved"
      readonly workflowId: string
      readonly stepId: string
      readonly requestId: string
      readonly title?: string
      readonly decision: ApprovalDecision
      readonly actor?: string
      /** What answered it when no person did, such as an `EFFECT_CI_APPROVAL_*` variable. */
      readonly via?: string
      /** An earlier matching approval answered it. */
      readonly replayed?: true
      readonly timestamp: string
    }
  | {
      readonly type: "workflow.started"
      readonly workflowId: string
      readonly environment: string
      readonly mode: WorkflowPlan["mode"]
      readonly timestamp: string
    }
  | {
      readonly type: "dependency.added"
      readonly workflowId: string
      readonly stepId: string
      readonly dependency: string
      readonly timestamp: string
    }
  | {
      readonly type: "step.status"
      readonly workflowId: string
      readonly stepId: string
      readonly status: PlanNode["status"]
      readonly optional: boolean
      readonly timestamp: string
    }
  | {
      readonly type: "step.command.failed"
      readonly workflowId: string
      readonly stepId: string
      readonly diagnostics: CommandDiagnostics
      readonly timestamp: string
    }
  | {
      readonly type: "step.command.unavailable"
      readonly workflowId: string
      readonly stepId: string
      readonly stage: "container-execution" | "checkpoint-ack"
      readonly timestamp: string
    }
  | {
      readonly type: "step.output"
      readonly workflowId: string
      readonly stepId: string
      readonly stream: "stdout" | "stderr"
      readonly text: string
      readonly timestamp: string
    }
  | {
      readonly type: "workflow.plan"
      readonly workflowId: string
      readonly plan: WorkflowPlan
      readonly timestamp: string
    }
  | {
      readonly type: "workflow.completed"
      readonly workflowId: string
      readonly conclusion: "success" | "failure"
      readonly timestamp: string
    }

interface RuntimeNode {
  readonly id: string
  readonly artifacts: Array<{
    readonly direction: "publish" | "restore"
    readonly name: string
    readonly paths: ReadonlyArray<string>
  }>
  readonly commands: Array<PlannedCommand>
  readonly approvals: Array<PlanApproval>
  kind?: "approval"
  condition?: Condition
  rollbackFor?: string
  readonly secrets: Set<string>
  executedCommands: number
  verifiedCommands: number
  /** Of the executed ones, those that aren't `vp run`. */
  otherCommands: number
  tasks?: { readonly reused: number; readonly total: number }
  codeRan?: true
  checkedOut?: true
  failure?: true
  /** One command did the work of several steps, and says when this one ended and whether it was reused. */
  shared?: { readonly endedAt?: number; readonly reused?: boolean }
  status: PlanNode["status"]
}

/** A failed check as `EFFECT_CI_FAILURE` names it. */
interface FailedStep { readonly check: string; readonly error: string; readonly lines: ReadonlyArray<string> }
const failedStep = (check: string, error: unknown): FailedStep => {
  const text = error instanceof CommandError && error.output ? `${error.output.stderr}\n${error.output.stdout}` : error instanceof Error ? error.message : String(error)
  const lines = plainText(text).split("\n").filter((line) => line.trim()).slice(-60)
  return { check, error: (lines.find(namesFailure) ?? lines.at(-1) ?? "").trim().slice(0, 200), lines }
}

/** @internal Runtime service shape; exported only so declarations can name it. */
export interface RuntimeShape {
  readonly definitions: Map<string, StepDefinition>
  readonly ci: boolean
  readonly workflowId: string
  readonly mode: WorkflowPlan["mode"]
  readonly force: boolean
  readonly coordinator: StepCoordinator | undefined
  readonly nodes: Map<string, RuntimeNode>
  /** The steps of this run that failed, for `CI.env("EFFECT_CI_FAILURE")`. */
  readonly failures: Array<FailedStep>
  readonly afterEdges: Set<string>
  readonly edges: Set<string>
  readonly optionalSteps: Set<string>
  /** While planning: how each step is asked for, by who asks. */
  readonly asks: Map<string, Map<string, Array<Ask>>>
  readonly outputs: Map<string, unknown>
  readonly cache: Cache.Cache<string, unknown, unknown, Runtime>
  readonly addDependency: (parent: string, child: string) => Effect.Effect<void>
  /** Records that `parent`'s current sequence yields `child`: a dependency, and an order after what it yielded before. */
  readonly demand: (parent: string, child: string, ask?: Ask) => Effect.Effect<void>
  /** Whether `parent` has done nothing yet, and waits for what it asks for next. */
  readonly opening: (parent: string) => Effect.Effect<boolean>
  /** What each step asked for, in order. */
  readonly bodies: ReadonlyMap<string, ReadonlyArray<Demand>>
  /** Gives each step no use reached the order its skipped uses had. */
  readonly settleOrder: () => void
  /** Runs the workflow body as the root sequence of demands. */
  readonly root: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>
  /** Tells what each approval of this run let it do. */
  readonly settleApprovals: Effect.Effect<void>
  readonly markOptional: (stepId: string) => Effect.Effect<void>
  /** A step, or the workflow around it ("$workflow"), used a field of the event. */
  readonly readEvent: (stepId: string, field: string) => void
  /** A step, or the workflow, got `value` from the step or question `from`. */
  readonly receive: (stepId: string, from: string, value: unknown) => void
  /** What a plan can't know: the steps that looked for a file that isn't there yet, those that gave the workflow's own
   * code a value a run may change, and those it asked for after that, or an approval with such a text. */
  readonly guess: { readonly absent: Set<string>; readonly given: Set<string>; readonly unsure: Set<string>
    /** The steps that made a network call, which a plan answers itself (`emptyAnswer`). */
    readonly called: Set<string> }
  /** What is around the workflow's code, and what that provides to each step: where it is first asked for, and by which step each time. */
  readonly provided: { before: Services; readonly to: Map<string, Array<Provided>>; readonly looked: Map<string, Set<string>> }
  /** The code runs a step again from outside it. The run fails with this, whatever the code makes of it. */
  repeated?: LimitAroundStep
  /** The executor starts the steps' Containers itself. */
  readonly sizesContainers: boolean
  /** The size of each step's Container: the largest it was asked for with. `started`: a host started it. */
  readonly sizes: { readonly asked: Map<string, ContainerSize>; readonly started: Map<string, ContainerSize | undefined>; undoing?: true }
  /** The fields of the event the workflow's own code used so far. */
  readonly usedByWorkflow: () => ReadonlyArray<string>
  readonly skip: (stepId: string, condition: Condition) => Effect.Effect<void>
  readonly registerRollback: (
    primaryId: string,
    rollbackId: string,
    rollback: Effect.Effect<unknown, unknown, any>,
  ) => Effect.Effect<void, unknown, any>
  readonly unwind: (original: unknown) => Effect.Effect<undefined, RollbackError>
  readonly requireSecret: (stepId: string, name: string) => Effect.Effect<void>
  readonly recordArtifact: (
    stepId: string,
    artifact: {
      readonly direction: "publish" | "restore"
      readonly name: string
      readonly paths: ReadonlyArray<string>
    },
  ) => Effect.Effect<void>
  readonly recoverOptional: (stepId: string) => Effect.Effect<boolean>
  /** `parent` asked for a step that failed, and has to do without. */
  readonly needed: (parent: string) => void
  readonly execute: (
    stepId: string,
    workspace: Workspace,
    command: string,
    options?: ExecOptions,
  ) => Effect.Effect<Workspace, CommandFailure>
  /** One command that does the work of several steps, which hear of it from who reads its output. */
  readonly shared: {
    readonly run: (workspace: Workspace, command: string, shown: string, onOutput: (text: string) => void) => Effect.Effect<CommandExecutionResult, CommandFailure>
    readonly started: (stepId: string, command: string, at: number) => Effect.Effect<void>
    readonly output: (stepId: string, text: string) => void
    readonly ended: (stepId: string, how: { readonly at: number; readonly reused: boolean; readonly output: string }) => Effect.Effect<void>
  }
  readonly readFile: (
    stepId: string,
    workspace: Workspace,
    path: string,
  ) => Effect.Effect<string | undefined, unknown>
  readonly exists: (
    stepId: string,
    workspace: Workspace,
    path: string,
  ) => Effect.Effect<boolean, unknown>
  readonly changed: (stepId: string, workspace: Workspace, patterns: string | ReadonlyArray<string>) => Effect.Effect<boolean, unknown>
  readonly checkpoint: (
    stepId: string,
    workspace: Workspace,
    name: string,
  ) => Effect.Effect<WorkspaceCheckpoint, unknown>
  readonly restore: (
    stepId: string,
    checkpoint: WorkspaceCheckpoint,
  ) => Effect.Effect<Workspace, unknown>
  readonly requestApproval: (
    stepId: string,
    request: ApprovalRequest,
  ) => Effect.Effect<ApprovalResult, ApprovalError>
}

const eventFileDescriptor = Number(givenVariable("EFFECT_CI_EVENT_FD"))

export type RuntimeEventHandler = (event: RuntimeEvent) => void | Promise<void>
export type WorkflowAttemptHandler = (attempt: WorkflowAttempt) => void | Promise<void>

const writeEvent = (event: RuntimeEvent): void => {
  if (!Number.isInteger(eventFileDescriptor)) return
  writeSync(eventFileDescriptor, `${JSON.stringify(event)}\n`)
}

const makeEventEmitter = (handler?: RuntimeEventHandler, observers?: RuntimeObservers) =>
  (event: RuntimeEvent): Effect.Effect<void> => Effect.promise(async () => {
    writeEvent(event)
    await handler?.(event)
    await observers?.publish(event)
  })

const publishAttempt = (
  handler: WorkflowAttemptHandler | undefined,
  attempt: WorkflowAttempt,
): Effect.Effect<void> => Effect.promise(async () => {
  await handler?.(attempt)
})

class Runtime extends Context.Service<Runtime, RuntimeShape>()(
  "@effect-ci/Runtime",
) {}

class CurrentStep extends Context.Service<CurrentStep, string>()(
  "@effect-ci/CurrentStep",
) {}

/** One-based attempt supplied by the local or durable policy interpreter. */
export class Attempt extends Context.Service<Attempt, number>()("@effect-ci/Attempt") {}

/** Capability-backed actions must be able to declare dependencies without executing during planning. */
export const executionMode = Effect.gen(function* () {
  return guessing(yield* Runtime).mode
})
const currentMode = Effect.map(Runtime, ({ mode }) => mode)
/** The project's code learns something here that a run may answer otherwise. */
const guessing = (runtime: RuntimeShape): RuntimeShape => {
  if (runtime.mode === "plan") planGuesses.count++
  return runtime
}

/**
 * In a plan, succeeds with `value` instead of running the effect:
 * `site.publish(source).pipe(CI.whenPlanning(() => emptySite))`. For what a plan can't do, such as
 * reading a file a command writes. `workspace.exec` needs none: a plan records commands without running them.
 */
export const whenPlanning: {
  <A2>(value: () => A2): <A, E, R>(self: Effect.Effect<A, E, R>) => Effect.Effect<A | A2, E, R | Runtime>
  <A, E, R, A2>(self: Effect.Effect<A, E, R>, value: () => A2): Effect.Effect<A | A2, E, R | Runtime>
} = dual(2, <A, E, R, A2>(self: Effect.Effect<A, E, R>, value: () => A2): Effect.Effect<A | A2, E, R | Runtime> =>
  Effect.flatMap(Runtime, (runtime): Effect.Effect<A | A2, E, R> => guessing(runtime).mode !== "plan" ? self : Effect.map(Effect.serviceOption(CurrentStep), step => {
    if (step._tag === "Some" && step.value === "$workflow") runtime.guess.given.add("CI.whenPlanning")
    return value()
  })))

/** Whether this run skips cache reuse, so toolchains can bypass their own caches too. */
export const forced = Effect.gen(function* () {
  return guessing(yield* Runtime).force
})
class PolicyBody extends Context.Service<PolicyBody, boolean>()("@effect-ci/PolicyBody") {}

/** How a step is asked for, while planning: `CI.when` and `CI.optional` around it. One step may be asked for in several ways. */
interface Ask {
  readonly conditions: ReadonlyArray<Condition>
  /** This run's event meets the conditions. */
  readonly live: boolean
  readonly optional: boolean
}
/** One time a step asks for another. */
interface Demand {
  readonly id: string
  readonly ask: Ask
  /** The step did nothing before it, and goes on only when it ends. */
  readonly opens: boolean
  /** What starts with it (`CI.all`), when it opens the body beside others. */
  readonly beside?: ReadonlyArray<string>
  /** The steps it did before it, when it did nothing else. */
  readonly behind?: ReadonlyArray<string> | undefined
}
/** The steps a body starts with, all at once: a `CI.all` of nothing but steps. */
const Together = Context.Reference<{ readonly parent: string; readonly ids: ReadonlyArray<string> } | undefined>("@effect-ci/Together", { defaultValue: () => undefined })
const plainAsk: Ask = { conditions: [], live: true, optional: false }
const Asking = Context.Reference<Ask>("@effect-ci/Asking", { defaultValue: () => plainAsk })
/** The steps this run fails with (StepsNeeded), and the first that failed. */
const Needed = Context.Reference<{ readonly ids: ReadonlySet<string>; readonly fail: () => void; readonly failed: Deferred.Deferred<never, unknown>; over: boolean } | undefined>("@effect-ci/Needed", { defaultValue: () => undefined })
/** While a plan finds its checks: how the steps the workflow asks for end (plan-checks.ts). */
const PlanGate = Context.Reference<Gate | undefined>("@effect-ci/PlanGate", { defaultValue: () => undefined })
/** Ends a step the workflow asked for as `gate` says. Its body was planned, or is now. */
const gated = (gate: Gate, id: string, planned: Effect.Effect<unknown, unknown, any>): Effect.Effect<unknown, unknown, any> => Effect.suspend(() => {
  if (gate.over) return Effect.interrupt
  gate.reached.add(id)
  // Another CI.image is the host's to give: the step is planned in it later.
  return planned.pipe(Effect.catchIf((error) => error instanceof ImageRequiredError, () => Effect.undefined),
    Effect.flatMap((value) => gate.failed.has(id) ? Effect.fail(checkFailed(gate, id)) : gate.blocked(id) ? Effect.andThen(Effect.sync(() => { gate.open = true }), Effect.interruptible(Effect.never).pipe(
      Effect.onInterrupt(() => Effect.sync(() => { if (gate.passes && !gate.over) gate.limited.add(id) })))) : Effect.succeed(value)))
})

export interface ActionExecutionResult {
  readonly value: unknown
  readonly commands: ReadonlyArray<PlannedCommand>
  readonly events?: ReadonlyArray<RuntimeEvent>
  readonly metadata?: Pick<PlanNode, "artifacts" | "secrets" | "approvals">
}

/** Runner boundary for a policy-bearing leaf body, after dependencies resolve. */
export interface ActionExecutor {
  readonly execute: (request: {
    readonly sensitive?: boolean
    readonly stepId: string
    readonly options: WorkflowStepConfig
    readonly run: (attempt: number) => Effect.Effect<ActionExecutionResult, unknown, any>
  }) => Effect.Effect<ActionExecutionResult, unknown, any>
}

export class CommandError extends Error {
  readonly _tag = "CommandError"
  readonly stepId: string
  readonly command: string
  readonly cwd: string
  readonly exitCode: number
  readonly details: string | undefined
  readonly output: { readonly stdout: string; readonly stderr: string; readonly truncated: boolean } | undefined

  constructor(
    stepId: string,
    command: string,
    cwd: string,
    exitCode: number,
    details?: string,
    output?: { readonly stdout: string; readonly stderr: string; readonly truncated: boolean },
  ) {
    super(`Command failed (${exitCode}): ${command}${details ? `\n${details}` : ""}`)
    this.stepId = stepId
    this.command = command
    this.cwd = cwd
    this.exitCode = exitCode
    this.details = details
    this.output = output
  }
}

export type CommandFailure = CommandError | CommandCheckpointError | CommandExecutionError

export interface ApprovalRequest {
  readonly title: string
  /** What approving does, under the title. Optional: without it, every prompt shows the title alone. */
  readonly summary?: string
  /** Distinguishes several approvals one action requests; part of the request id. */
  readonly id?: string
  readonly approveLabel?: string
  readonly rejectLabel?: string
  /**
   * Another system's own approval, as argv: `["npm", "stage", "approve", id]`. Approving
   * runs it as the approver, in their terminal, without a shell and without the step's
   * `CI.env` secrets, so its prompts (2FA) appear there. A nonzero exit rejects. A handler
   * that can't run it (no terminal, hosted) fails the request with the command to run.
   */
  readonly command?: ReadonlyArray<string>
}

export type ApprovalDecision = "approved" | "rejected"

export interface ApprovalResult {
  readonly decision: ApprovalDecision
  readonly actor?: string
  /** What answered it when no person did, such as the `EFFECT_CI_APPROVAL_SHIP_IT` variable. */
  readonly via?: string
}

export interface ApprovalRuntimeRequest extends Omit<ApprovalRequest, "summary"> {
  /** The request's summary, or "" when it has none: handlers show the title alone. */
  readonly summary: string
  readonly requestId: string
  readonly stepId: string
  readonly workflowId: string
  /** The request's hash: any changed field gives another key. */
  readonly key: string
}

// Every field of the request: a changed title, summary, label or anything added later asks again.
const approvalKey = (request: ApprovalRequest): string =>
  createHash("sha256").update(JSON.stringify(Object.entries(request).sort(([a], [b]) => a.localeCompare(b))))
    .digest("hex").slice(0, 16)

/** Ask for approval here. The step splits: work before this line, the approval, then the rest. */
export const approval = (request: ApprovalRequest): Effect.Effect<void, ApprovalError, Approval | Runtime | CurrentStep> =>
  Effect.flatMap(Approval, (service) => Effect.asVoid(service.request(request)))

export interface ApprovalHandler {
  /** Runs `ApprovalRequest.command` in the approver's terminal. Without it, a request with a command fails. */
  readonly runsCommands?: boolean
  readonly request: (
    request: ApprovalRuntimeRequest,
  ) => Effect.Effect<ApprovalResult, unknown>
  /** Signed answer links for notifiers, minted before the request is announced. */
  readonly links?: (request: ApprovalRuntimeRequest) => Effect.Effect<ApprovalLinks | undefined>
}

export class ApprovalError extends Error {
  readonly _tag = "ApprovalError"
  readonly stepId: string
  readonly decision: "rejected" | "unavailable"

  constructor(
    stepId: string,
    decision: "rejected" | "unavailable",
    message: string,
  ) {
    super(message)
    this.stepId = stepId
    this.decision = decision
  }
}

export class SecretError extends Error {
  readonly _tag = "SecretError"
  readonly secret: string

  constructor(secret: string, message = `Missing required secret: ${secret}`) {
    super(message)
    this.secret = secret
  }
}

export class ImageNotFoundError extends Error {
  readonly _tag = "ImageNotFoundError"
  readonly dockerfile: string

  constructor(dockerfile: string) {
    super(`CI.image: no Dockerfile at ${dockerfile}. Name it relative to the workflow file: ` +
      `CI.image(new URL("./Dockerfile", import.meta.url))`)
    this.dockerfile = dockerfile
  }
}

/** Run this workflow in a container built from `dockerfile`, like `runs-on` or
 * a job `container:`. Name it relative to the workflow file, so the path is
 * checked and never guessed: `CI.image(new URL("./Dockerfile", import.meta.url))`.
 * A missing Dockerfile fails the workflow when it plans, locally too.
 *
 * The image is named after the Dockerfile and the files its `COPY`/`ADD` read
 * from its directory, the build context (`imageName`). A host
 * picks the machine before project code runs, so a run that started elsewhere
 * fails here at once, and the host runs it again in that image, building it
 * first, in the run, when it lacks it. A local run uses your machine. */
export const image = (dockerfile: URL): Effect.Effect<void, ImageRequiredError | ImageNotFoundError> => Effect.suspend((): Effect.Effect<void, ImageRequiredError | ImageNotFoundError> => {
  const path = dockerfile.protocol === "file:" ? fileURLToPath(dockerfile) : undefined
  if (!path || !existsSync(path)) return Effect.fail(new ImageNotFoundError(path ?? dockerfile.href))
  const current = givenVariable("EFFECT_CI_IMAGE")
  if (current === undefined) return Effect.void
  const name = dockerfileImageName(path)
  return current === name ? Effect.void
    : Effect.flatMap(Effect.serviceOption(CurrentStep), step => Effect.fail(new ImageRequiredError(relative(realpathSync(process.cwd()), realpathSync(path)), name, current,
      step._tag === "Some" && step.value !== "$workflow" ? step.value : undefined)))
})

export interface SecretResolver {
  /** Names this host also permits commands to receive. Default: none. */
  readonly allowEnv?: readonly string[]
  /** Why a name has no value: nobody set it, or this run may not have it. Undefined when it has one, or nothing is known. */
  readonly absent?: (name: string) => "unset" | "withheld" | undefined
  readonly resolve: (
    name: string,
  ) => Effect.Effect<Redacted.Redacted<string>, SecretError>
}

class SecretStore extends Context.Service<SecretStore, SecretResolver>()(
  "@effect-ci/SecretStore",
) {}

/** Names and values `CI.secret` declared or resolved in this process. A name
 * marked here leaves the environment local commands inherit, and its value is
 * scrubbed from their output: an environment variable is only a secret once
 * `CI.secret` asks for it. */
const markedSecrets = { names: new Set<string>(), values: new Set<string>() }

/** `text` without the values bound to a command (any length) or any resolved secret value. */
const redactBound = (bindings: CommandBindings | undefined) => {
  const values = Array.from(bindings?.values() ?? [], value => Redacted.value(value))
    .filter(Boolean).sort((a, b) => b.length - a.length)
  return (text: string) => scrubSecrets(values.reduce((out, value) => out.replaceAll(value, "[redacted]"), text))
}

/** Replace every resolved secret value in `text` (values under 4 characters are not scrubbed). */
export const scrubSecrets = (text: string, values: Iterable<string> = markedSecrets.values): string => {
  let result = text
  for (const value of [...values].sort((a, b) => b.length - a.length))
    if (value.length >= 4) result = result.replaceAll(value, "[redacted]")
  return result
}

/** The running step attempt's replay, when the current step is the one that owns it. */
const ownReplay = Effect.gen(function* () {
  const scope = yield* StepEnvironment
  return scope?.stepId === (yield* CurrentStep) ? scope.replay : undefined
})

/** The step bodies being planned now. */
const planning = new Set<{ readonly id: string; readonly runtime: RuntimeShape }>()
const planBody = <A, E, R>(runtime: RuntimeShape, id: string, body: Effect.Effect<A, E, R>) => Effect.suspend(() => {
  const at = { id, runtime }
  planning.add(at)
  return Effect.ensuring(body, Effect.sync(() => { planning.delete(at) }))
})
/** What a plan gives a step for its own network call: an empty answer, so it still sees what the step does after it. */
const emptyAnswer = (steps: ReadonlyArray<{ readonly id: string; readonly runtime: RuntimeShape }>): Response => {
  planGuesses.count++
  for (const { id, runtime } of steps) runtime.guess.called.add(id)
  return Response.json({})
}
// The workflow's own code may ask what to run. In a Worker, a call that no fiber makes may be another request's.
const inWorker = globalThis.navigator?.userAgent === "Cloudflare-Workers"
if (typeof globalThis.fetch === "function") {
  const call = globalThis.fetch
  globalThis.fetch = Object.assign((async (...request: Parameters<typeof fetch>) => {
    const context = Fiber.getCurrent()?.context, id = context && Context.getOrUndefined(context, CurrentStep), runtime = context && Context.getOrUndefined(context, Runtime)
    // After an `await` there is no fiber to ask: any step being planned may be the one.
    const steps = !context ? inWorker ? [] : [...planning] : runtime?.mode === "plan" && id && id !== "$workflow" ? [{ id, runtime }] : []
    return steps.length ? emptyAnswer(steps) : call(...request)
  }) as typeof fetch, call)
}

/** What the workflow's own code used outside any step, or where no step can be named (after an `await`): an input of every step. */
const workflowCode = { commands: [] as Array<StepReplay.StepCommand & { readonly at: number }>, why: undefined as string | undefined, seen: new Set<string>(), temporary: [] as Array<string> }
onCodeUse(use => {
  // The host traces the whole process.
  if (Trace.tracedEnvironment()) return
  const context = Fiber.getCurrent()?.context
  if (context && Context.getOrUndefined(context, Runtime)?.mode === "plan") return
  const scope = context && Context.get(context, StepEnvironment)
  const inStep = scope !== undefined && scope.stepId === Context.getOrUndefined(context!, CurrentStep)
  // A step that is never stored.
  if (inStep && !scope.replay) return
  const step = inStep ? scope.replay : undefined, target = step ?? workflowCode
  if (use.kind === "unseen") {
    target.why ??= `${inStep ? "its code" : "ci.ts"} ${scrubSecrets(use.what).slice(0, 120)} itself, so what that read isn't known`
    return
  }
  const root = Trace.cacheRoot(process.cwd())
  if (use.kind === "write") {
    if (step && !relative(root, use.path).startsWith("..")) step.why ??= `its code changed '${relative(root, use.path)}' itself, which a replay wouldn't`
    return
  }
  // A folder of its own (mkdtemp) has another name every run, and only what the code put there.
  if (use.kind === "temporary") { workflowCode.temporary.push(use.path); return }
  if (workflowCode.temporary.some(prefix => use.path.startsWith(prefix) && /^[A-Za-z0-9]{6}(\/|$)/.test(use.path.slice(prefix.length)))) return
  if (!step) {
    if (workflowCode.seen.has(`${use.kind} ${use.path}`)) return
    workflowCode.seen.add(`${use.kind} ${use.path}`)
  }
  const input = Trace.codeInput(root, use.kind, use.path)
  if (input) target.commands.push(ran({ root, silent: true, stdout: "", stderr: "", record: { version: 10, command: "", ...input, outputs: {}, folders: [], replaced: [] } }))
})

/** A file a step's code read is its input, as one its command read is. The workflow's code may give what it read to a step it makes. */
const readByCode = (workspace: Workspace, path: string, answer: unknown) => Effect.gen(function* () {
  const runtime = yield* Runtime
  if (runtime.mode !== "execute" || workspace.kind !== "local") return
  const replay = yield* ownReplay, stepId = yield* CurrentStep
  if (!replay) return stepId === "$workflow" ? runtime.receive(stepId, `${workspace.cwd}/${path}`, answer) : undefined
  const root = Trace.cacheRoot(workspace.cwd), file = relative(root, join(realpathSync(workspace.cwd), path))
  const secret = Trace.mayHoldSecret(yield* SecretWrites, root, file)
  if (secret !== undefined) {
    replay.uncached = true
    recordNotKept(stepId, `it read '${file}', which may hold a secret`)
    yield* Effect.logWarning(`${stepId}: not cached: it read '${file}', which may hold a secret: ${secret}`)
  }
  replay.commands.push(ran({ root, silent: true, stdout: "", stderr: "",
    record: { version: 10, command: "", files: { [file]: Trace.fileDigest(root, file) }, dirs: {}, outputs: {}, folders: [], replaced: [] } }))
})

/** Before a step's first own operation: replays the step when its inputs are unchanged. */
const gateReplay = Effect.gen(function* () {
  const replay = yield* ownReplay
  if (replay) yield* replay.gate
})

/**
 * Declares and resolves a secret without making its value plan-serializable.
 * Runners may back this with environment variables, Varlock, Cloudflare's
 * secret store, or an RPC capability that never enters the workload container.
 */
export const secret = (
  name: string,
): Effect.Effect<Redacted.Redacted<string>, SecretError, Runtime | CurrentStep | SecretStore> =>
  Effect.andThen(Effect.map(Runtime, guessing), resolveSecret(name))

/** For `CI.env`, which gives the project's code no value: a plan guesses nothing there. */
const resolveSecret = (
  name: string,
): Effect.Effect<Redacted.Redacted<string>, SecretError, Runtime | CurrentStep | SecretStore> => {
  if (!name.trim()) throw new Error("CI secret name cannot be empty")

  return Effect.gen(function* () {
    const runtime = yield* Runtime
    const stepId = yield* CurrentStep
    yield* runtime.requireSecret(stepId, name)
    markedSecrets.names.add(name)
    yield* gateReplay

    if (runtime.mode === "plan") {
      return Redacted.make("", { label: name })
    }

    const store = yield* SecretStore, writes = yield* SecretWrites
    return yield* store.resolve(name).pipe(Effect.tap(value => Effect.sync(() => {
      markedSecrets.values.add(Redacted.value(value))
      // A workflow in a Worker has no checkout here, and keeps no records.
      try { Trace.secretGiven(writes, Trace.cacheRoot(process.cwd())) } catch { /* nothing to keep them in */ }
    })))
  })
}

/** Gives the step's next commands a value the host compares. Planning gives none. */
const bindInput = (scope: { readonly stepId: string; readonly declared: Map<string, string> }, name: string, mayBeUnset = false) => Effect.gen(function* () {
  const runtime = yield* Runtime
  if (name === EventInputs.failureVariable) runtime.nodes.get(scope.stepId)!.failure = true
  if (runtime.mode === "plan") return
  runtime.readEvent(scope.stepId, name)
  const value = givenVariable(name) ?? (name === EventInputs.failureVariable && !onHost() ? JSON.stringify({ checks: runtime.failures }) : undefined)
  if (value !== undefined) scope.declared.set(name, value)
  else if (!mayBeUnset && EventInputs.hostNames.has(name)) return yield* Effect.fail(new SecretError(name, `${name} isn't set. A host sets it for the steps it runs.`))
})

const notPlanned = "A host gives a step the secrets its plan asks for. A plan makes no network call: ask for this one before the step's own call, or outside what its answer decides."

/** A name nobody set. On a host, how to set it there. */
const notSet = (name: string) => onHost() ? `${name} isn't set on this host. Set it: ci secrets set ${name} --host <where it may go>` : `${name} isn't set. Set it`

/** What `CI.env` made, by name: `CI.optional` asks for it again. */
const envNames = new WeakMap<object, string>()

/** Bind a host-approved secret, what started the run (`GITHUB_REF`), or what a host says about itself (`EFFECT_CI_HOST_NAME`)
 * to subsequent commands in this step attempt. All but the secret are inputs of the step: another value runs it again.
 * One that isn't set fails the step, unless it is `CI.optional(CI.env("NAME"))`: then setting it runs the step again. */
export const env = (name: string) => {
  const bound = bindEnv(name, false)
  envNames.set(bound, name)
  return bound
}
/** Whether the account id here came with the host's deploy token, not as a secret the operator stored. */
const ownAccount = (store: SecretResolver): boolean => onHost() && !store.allowEnv?.includes("CLOUDFLARE_ACCOUNT_ID") && !!givenVariable("CLOUDFLARE_ACCOUNT_ID")
const bindEnv = (name: string, mayBeUnset: boolean) => Effect.gen(function* () {
  yield* gateReplay
  const scope = yield* StepEnvironment
  if (!scope || scope.stepId !== (yield* CurrentStep) || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) ||
    name === "EFFECT_CI_EVENT_FD" || name === "EFFECT_CI_ENV") {
    return yield* Effect.fail(new SecretError(name, "CI.env requires a valid variable name inside a step or action body"))
  }
  if (EventInputs.isInput(name)) return yield* bindInput(scope, name, mayBeUnset)
  const runtime = yield* Runtime
  if (runtime.mode === "execute") {
    const store = yield* SecretStore, absent = store.absent?.(name)
    // The host's own, beside its deploy token: no secret, so compared like the host's other names.
    if (name === "CLOUDFLARE_ACCOUNT_ID" && ownAccount(store)) return yield* bindInput(scope, name)
    if (absent === "withheld") return yield* Effect.fail(new SecretError(name, name === "SLACK_BOT_TOKEN"
      ? "SLACK_BOT_TOKEN is the host's own: it posts the run's questions to Slack with it, and no step gets it."
      : `${name} is withheld from this run: a host gives it only to what landed on the branch it deploys.`))
    if (mayBeUnset) runtime.readEvent(scope.stepId, `${EventInputs.whetherSet}${name}`)
    if (absent === "unset") return mayBeUnset ? undefined
      : yield* Effect.fail(new SecretError(name, `${notSet(name)}, or write CI.optional(CI.env("${name}")) if the step works without it.`))
    if (!scope.supported || !store.allowEnv?.includes(name)) return yield* Effect.fail(new SecretError(name, `Host does not allow CI.env(${name})${onHost() ? `. ${notPlanned}` : ""}`))
  }
  scope.bindings.set(name, yield* resolveSecret(name))
  // A host gives its deploy token together with the account it is for: `cf deploy` needs both. The account is compared.
  if (name === "CLOUDFLARE_API_TOKEN" && runtime.mode === "execute" && ownAccount(yield* SecretStore)) yield* bindInput(scope, "CLOUDFLARE_ACCOUNT_ID")
})

export class RollbackError extends Error {
  readonly _tag = "RollbackError"
  readonly stepId: string
  readonly original: unknown
  readonly rollback: unknown

  constructor(
    stepId: string,
    original: unknown,
    rollback: unknown,
  ) {
    super(`Rollback for ${stepId} failed after the original step failed`, {
      cause: new AggregateError([original, rollback]),
    })
    this.stepId = stepId
    this.original = original
    this.rollback = rollback
  }
}

export interface ApprovalService {
  readonly request: (
    request: ApprovalRequest,
  ) => Effect.Effect<ApprovalResult, ApprovalError, Runtime | CurrentStep>
}

export class Approval extends Context.Service<Approval, ApprovalService>()(
  "@effect-ci/Approval",
) {}

export type WorkspaceKind = "local" | "remote"

const lookedFor = (found: boolean) => Effect.gen(function* () {
  const { guess, mode } = yield* Runtime, stepId = yield* CurrentStep
  if (mode !== "plan" || (yield* OwnLookup)) return
  planGuesses.count++
  if (!found) guess.absent.add(stepId)
  if (stepId === "$workflow") guess.given.add(stepId)
})

/** Refuses a workspace the step captured from outside: the plan wouldn't know the step needs what made it. */
const ownWorkspace = (runtime: RuntimeShape, stepId: string, workspace: Workspace, use: string): Effect.Effect<void> => {
  if (stepId === "$workflow" || !captured(runtime, stepId, workspace)) return Effect.void
  const { from, given } = cameFrom(runtime, workspace)
  // A command in the workflow is a node too, but nothing a step can yield.
  const giver = from.filter((id) => runtime.definitions.get(id)?.command).at(-1) ?? from.at(-1), made = giver === undefined ? undefined : runtime.definitions.get(giver)
  const constantOf = (id: string) => exportNames.get(runtime.definitions.get(id) ?? {}) ?? variableName(id)
  const folder = relative(given.cwd, workspace.cwd)
  const refuse = (why: string, code: string) => Effect.die(new WorkflowPlanError(`${stepId} uses a workspace it never asked for${why}:

  CI.step(${JSON.stringify(stepId)}, function* () {
    const workspace = yield* ${code}
    yield* workspace.${folder ? `directory(${JSON.stringify(folder)}).` : ""}${use.length > 100 ? `${use.slice(0, 100)}…` : use}
  })

A function that makes this step takes no workspace: () => CI.step(${JSON.stringify(stepId)}, …)
`))
  if (giver === undefined) return refuse(". Yield it inside the step", "CI.workspace")
  if (!made) return refuse(". Restore it inside the step", giver)
  return made.command
    ? refuse(`. ${JSON.stringify(giver)} ran in it before: make that a step, and yield it inside this one`, constantOf(giver))
    : from.length > 1
      ? refuse(`. It came from ${from.map((id) => JSON.stringify(id)).join(" or ")}: yield the one whose files it needs`, from.map(constantOf).join(" /* or */ "))
      : refuse(`. It came from the step ${JSON.stringify(giver)}: yield that step inside this one`, constantOf(giver))
}
/** What a step's constant is probably called: `buildDocs` for "build docs". */
const variableName = (id: string): string => {
  const name = id.replace(/[^A-Za-z0-9]+(.)?/g, (_, next: string | undefined) => next?.toUpperCase() ?? "")
  return /^[A-Za-z]/.test(name) ? name : `step${name}`
}
/** The installs of a project without a ci.ts: Effect CI's own code, which writes nothing itself. */
const ownInstalls = new WeakSet<object>()
/** A step that only checked out: `CI.workspace` does what it did. */
const onlyChecksOut = (runtime: RuntimeShape, definition: StepDefinition): boolean => {
  const node = runtime.nodes.get(definition.id)
  return definition === actionDefinitions.get(workspace as object) || (!definition.command && !!node && !node.commands.length && !node.artifacts.length &&
    ![...runtime.edges].some((edge) => edge.startsWith(`${definition.id}->`)))
}

/** A directory a step runs commands in. `yield* CI.workspace` gives this run's installed checkout. */
export class Workspace {
  readonly cwd: string
  readonly kind: WorkspaceKind
  readonly id: string | undefined
  readonly revision: WorkspaceCheckpointHandle | undefined

  private constructor(
    cwd: string,
    kind: WorkspaceKind,
    id?: string,
    revision?: WorkspaceCheckpointHandle,
  ) {
    this.cwd = cwd
    this.kind = kind
    this.id = id
    this.revision = revision
  }

  static local(cwd: string): Workspace {
    return new Workspace(cwd, "local")
  }

  static remote(
    id: string,
    cwd: string,
    revision?: WorkspaceCheckpointHandle,
  ): Workspace {
    return new Workspace(cwd, "remote", id, revision)
  }

  withRevision(revision: WorkspaceCheckpointHandle): Workspace {
    return sameWorkspace(new Workspace(this.cwd, this.kind, this.id, revision), this)
  }

  directory(path: string): Workspace {
    if (!path || path.startsWith("/") || path.split("/").includes("..")) {
      throw new Error(`Workspace directory must be relative: ${path}`)
    }

    return sameWorkspace(new Workspace(join(this.cwd, path), this.kind, this.id, this.revision), this)
  }

  /**
   * Runs a command. Locally, a package.json script runs through Vite+'s cache, and anything
   * else, such as `cf deploy`, through effect-ci's tracer, which records what it read and wrote.
   * A step whose traced commands' inputs are unchanged since its last pass replays as a whole
   * (see step-replay.ts). `effect-ci run --force` runs every step.
   */
  exec(command: string, options?: ExecOptions): Effect.Effect<Workspace, CommandFailure, Runtime | CurrentStep> {
    const workspace = this
    return Effect.gen(function* () {
      const runtime = yield* Runtime
      const stepId = yield* CurrentStep
      // In a workflow body the command is its own node, named by the command: what the workflow
      // yielded before it (an approval, say) comes first, like a workflow-body approval.
      if (stepId === "$workflow") {
        // Each evaluation of a plan names them anew, so the same command keeps its name.
        const gate = yield* PlanGate, taken = (id: string) => gate ? gate.named.has(id) || (runtime.definitions.has(id) && !runtime.definitions.get(id)!.command) : runtime.definitions.has(id)
        let id = command
        for (let n = 2; taken(id); n++) id = `${command} ${n}`
        if (gate) gate.named.add(id)
        giveWorkspace(runtime, id, workspace)
        // It runs in a workspace an earlier step may have returned, so it can't run by itself.
        // The node fails only as its command does: a workflow body is never inside a native checkpoint.
        return yield* (runStep<Workspace>({ id, inline: true, command: true, uses: () => cameFrom(runtime, workspace).from, options: {}, body: workspace.exec(command, options) }) as
          Effect.Effect<Workspace, CommandFailure, Runtime | CurrentStep>)
      }
      yield* ownWorkspace(runtime, stepId, workspace, `exec(${JSON.stringify(command)})`)
      const scope = yield* StepEnvironment
      const own = scope?.stepId === stepId ? scope : undefined
      if (own?.replay) yield* own.replay.gate
      const bindings = own?.bindings.size ? new Map(own.bindings) : undefined
      // Not an error to go on from: the step would ship files that aren't those it asked for.
      yield* noteCommand(command)
      yield* checkUses(message => new WorkflowOperationError(message)).pipe(Effect.orDie)
      const declared = own?.declared.size ? Object.fromEntries(own.declared) : undefined
      if (runtime.mode === "execute") for (const name of EventInputs.hiddenNamed(command))
        if (!own?.declared.has(name) && !own?.bindings.has(name)) yield* Effect.logWarning(EventInputs.hiddenNote(name))
      const { trace, ...rest } = options ?? {}
      const direct = { ...rest, ...(declared ? { [declaredEnv]: declared } : {}), ...(trace !== undefined ? { trace } : {}), ...(bindings ? { [boundEnv]: bindings } : {}) }
      // A CI.always step's commands run every time: no Vite+ cache, trace or replay.
      const always = runtime.definitions.get(stepId)?.always === true
      if (always && own?.replay) own.replay.uncached = true
      // The host's own install, asked for again: it can't be reused elsewhere, as if it ran here.
      if (runtime.mode === "execute" && workspace.kind === "local" && !always && !bindings && !declared && !options && installStands(workspace, command) && !(yield* forced)) {
        if (own?.replay) own.replay.uncached = true
        yield* noteHostInstall
        return yield* runtime.execute(stepId, workspace, command, { [hostRan]: true })
      }
      const cacheable = !always && !options?.[uncached] && !options?.diagnostic && trace === undefined &&
        workspace.kind === "local"
      if (trace === false && workspace.kind === "local") {
        recordNotKept(stepId, "the workflow runs a command with trace: false")
        yield* Effect.logInfo(`${command}: not cached (untraceable): the workflow runs it with trace: false`)
      }
      const found = cacheable ? (yield* TraceBinary)() : undefined
      // fspy can't trace inside a trace (on Linux at all; Vite+ 1.9 and earlier anywhere), so an
      // effect-ci started by a traced command runs its commands uncached instead of failing.
      const nested = cacheable && Trace.insideTrace(found)
      const tracer = !nested && Trace.cannotStart(found) ? undefined : found
      if (found && !tracer) recordNotKept(stepId, tracerCannotStart)
      if (found && !tracer && !saidCannotStart) {
        saidCannotStart = true
        yield* Effect.logWarning(`not reused: ${tracerCannotStart}`)
      }
      if (nested) {
        yield* Effect.logInfo(`${command}: ${Trace.nestedTraceNote}`)
        // For the host, which may keep these tasks' results for the check's next run (@effect-ci/cloudflare's shared-tasks.ts).
        const tasks = bindings || declared || always ? undefined : onlyTasks(workspace.cwd, command)
        if (tasks && onHost()) yield* Effect.sync(() => {
          const root = Trace.cacheRoot(workspace.cwd)
          mkdirSync(join(root, ".effect-ci/cache"), { recursive: true })
          appendFileSync(join(root, ".effect-ci/cache/vite-plus-commands"), `${JSON.stringify({ command: tasks, cwd: realpathSync(workspace.cwd) })}\n`)
        })
      } else if (cacheable && !bindings && !declared && (yield* VitePlusAvailable)(workspace)) {
        // A Vite+ project caches its package.json scripts with Vite+; every other command is traced.
        return yield* vitePlusExec(workspace, command, tracer, options?.[displayedCommand])
      } else if (tracer) {
        return yield* traceExec(workspace, command, tracer, bindings, declared, options?.[displayedCommand])
      }
      // A command the tracer doesn't see: its step can't be replayed.
      if (own?.replay) own.replay.uncached = true
      if (bindings && runtime.mode === "execute") Trace.unseenWrites(yield* SecretWrites, Trace.cacheRoot(workspace.cwd))
      return yield* runtime.execute(stepId, workspace, command, direct)
    })
  }

  readFile(path: string): Effect.Effect<string | undefined, unknown, Runtime | CurrentStep> {
    if (path.startsWith("/") || path.split("/").includes("..")) {
      return Effect.fail(new WorkflowOperationError(`Workspace path must be relative: ${path}`))
    }

    const workspace = this

    return Effect.gen(function* () {
      const runtime = yield* Runtime
      const stepId = yield* CurrentStep

      yield* ownWorkspace(runtime, stepId, workspace, `readFile(${JSON.stringify(path)})`)
      const content = yield* runtime.readFile(stepId, workspace, path)
      yield* lookedFor(content !== undefined)
      yield* readByCode(workspace, path, content)
      return content
    })
  }

  /** Reads a JSON file through a schema: `workspace.readJson("package.json", Schema.Struct({ version: Schema.String }))`. */
  readJson<S extends Schema.Constraint>(
    path: string,
    schema: S,
  ): Effect.Effect<S["Type"], unknown, Runtime | CurrentStep | S["DecodingServices"]> {
    return Effect.flatMap(this.readFile(path), (text) => text === undefined
      ? Effect.fail(new WorkflowOperationError(`${path} doesn't exist`))
      : Effect.promise(() => import("effect/Schema")).pipe(
        Effect.flatMap(Schema => Schema.decodeEffect(Schema.fromJsonString(schema))(text)),
        Effect.mapError((error) => new WorkflowOperationError(`${path}: ${error.message}`, { cause: error })),
      ))
  }

  exists(path: string): Effect.Effect<boolean, unknown, Runtime | CurrentStep> {
    if (path.startsWith("/") || path.split("/").includes("..")) {
      return Effect.fail(new WorkflowOperationError(`Workspace path must be relative: ${path}`))
    }

    const workspace = this

    return Effect.gen(function* () {
      const runtime = yield* Runtime
      const stepId = yield* CurrentStep

      yield* ownWorkspace(runtime, stepId, workspace, `exists(${JSON.stringify(path)})`)
      const found = yield* runtime.exists(stepId, workspace, path)
      yield* lookedFor(found)
      yield* readByCode(workspace, path, found)
      return found
    })
  }

  checkpoint(name: string): Effect.Effect<WorkspaceCheckpoint, unknown, Runtime | CurrentStep> {
    const workspace = this

    return Effect.gen(function* () {
      const runtime = yield* Runtime
      const stepId = yield* CurrentStep

      return yield* guessing(runtime).checkpoint(stepId, workspace, name)
    })
  }

  /** Compare deployable bytes against the host-selected successful baseline.
   * Without a provider or complete knowledge, run work rather than skip it.
   */
  changed(patterns: string | ReadonlyArray<string>): Effect.Effect<boolean, unknown, Runtime | CurrentStep> {
    const workspace = this
    return Effect.gen(function* () {
      return yield* guessing(yield* Runtime).changed(yield* CurrentStep, workspace, patterns)
    })
  }

}

export interface WorkspaceCheckpointHandle {
  readonly provider: string
  readonly value: unknown
}

export class WorkspaceCheckpoint {
  readonly name: string
  readonly workspace: Workspace
  readonly handle: WorkspaceCheckpointHandle

  constructor(
    name: string,
    workspace: Workspace,
    handle: WorkspaceCheckpointHandle,
  ) {
    this.name = name
    this.workspace = workspace
    this.handle = handle
  }

  restore(): Effect.Effect<Workspace, unknown, Runtime | CurrentStep> {
    const checkpoint = this

    return Effect.gen(function* () {
      const runtime = yield* Runtime
      const stepId = yield* CurrentStep

      const restored = yield* runtime.restore(stepId, checkpoint)
      madeWorkspace(runtime, stepId, restored, "CI.Artifact.restore(…)")
      return restored
    })
  }
}

/** A runner-owned, restorable filesystem result. */
export class WorkspaceArtifact {
  readonly name: string
  readonly paths: ReadonlyArray<string>
  readonly checkpoint: WorkspaceCheckpoint

  constructor(
    name: string,
    paths: ReadonlyArray<string>,
    checkpoint: WorkspaceCheckpoint,
  ) {
    this.name = name
    this.paths = paths
    this.checkpoint = checkpoint
  }
}

const validateArtifact = (
  name: string,
  paths: ReadonlyArray<string>,
): void => {
  if (!name.trim()) throw new Error("CI artifact name cannot be empty")
  if (paths.length === 0) throw new Error("CI artifact requires at least one path")

  for (const path of paths) {
    if (!path || path.startsWith("/") || path.split("/").includes("..")) {
      throw new Error(`CI artifact path must be repository-relative: ${path}`)
    }
  }
}

export const Artifact = {
  publish: (
    workspace: Workspace,
    options: { readonly name: string; readonly paths: ReadonlyArray<string> },
  ): Effect.Effect<WorkspaceArtifact, unknown, Runtime | CurrentStep> => {
    validateArtifact(options.name, options.paths)

    return Effect.gen(function* () {
      const runtime = yield* Runtime
      const stepId = yield* CurrentStep
      yield* runtime.recordArtifact(stepId, {
        direction: "publish",
        name: options.name,
        paths: options.paths,
      })
      const checkpoint = yield* workspace.checkpoint(`artifact:${options.name}`)

      return new WorkspaceArtifact(options.name, [...options.paths], checkpoint)
    })
  },
  restore: (
    artifact: WorkspaceArtifact,
  ): Effect.Effect<Workspace, unknown, Runtime | CurrentStep> => Effect.gen(function* () {
    const runtime = yield* Runtime
    const stepId = yield* CurrentStep
    yield* runtime.recordArtifact(stepId, {
      direction: "restore",
      name: artifact.name,
      paths: artifact.paths,
    })

    return yield* artifact.checkpoint.restore()
  }),
} as const

const shellQuote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`

// Prefer the project's own vp, which matches its vite-plus and cache format; fall back to the global one.
const vp = `PATH="$PWD/node_modules/.bin:$PATH" vp`

/**
 * What a cached `vp run` that just passed read and wrote, or why that isn't known. Vite+'s run plan lists it
 * for each task. Tracing the dry run that prints the plan adds what Vite+ read to make it: its config, the
 * manifests, the lockfile. A dry run starts no task, so there is no trace inside a trace.
 */
const vitePlusRecord = (run: {
  readonly root: string; readonly workspace: Workspace; readonly name: string; readonly shown: string; readonly tracer: string
  readonly before: Trace.Before; readonly held: ReturnType<typeof Trace.heldBefore>; readonly secretWrites: Trace.SecretWrites
}): Effect.Effect<Trace.TraceRecord | string> => Effect.gen(function* () {
  const { root, before, secretWrites } = run
  const directory = mkdtempSync(join(tmpdir(), "effect-ci-plan-")), file = join(directory, "trace.json")
  const found = yield* Effect.tryPromise(async () => {
    const { stdout } = await promisify(execFile)(run.tracer, [file, "sh", "-c", `${vp} run --dry-run --json --cache -vv ${shellQuote(run.name)}`],
      { cwd: run.workspace.cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, env: inheritedEnvironment() })
    return { tasks: planTrace(stdout, root), vitePlus: Trace.rawTrace(readFileSync(file, "utf8")) }
  }).pipe(Effect.orElseSucceed(() => undefined), Effect.ensuring(Effect.sync(() => rmSync(directory, { recursive: true, force: true }))))
  if (!found) return "Vite+ didn't say what it read"
  const { tasks, vitePlus } = found
  if (typeof tasks === "string") return tasks
  if (vitePlus.incomplete) return vitePlus.incomplete
  const planned = vitePlus.reads.map(path => resolve(run.workspace.cwd, path))
  // Vite+ lists only the variables that were set, so another one that matches would go unseen.
  const pattern = planned.filter(path => /\/vite\.config\.[cm]?[jt]s$/.test(path) && !path.includes("/node_modules/"))
    .flatMap(path => StepReplay.moduleTexts(path, root)).map(envPattern).find(Boolean)
  if (pattern) return `a task may use every variable named ${pattern}`
  // Vite+ puts a link back, a record of ours only files.
  const link = tasks.writes.find(path => lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink())
  if (link !== undefined) return `a task makes the link '${relative(root, link)}'`
  const wrote = new Set(tasks.writes), generated = tasks.writes.filter(generatedFile)
  const record = Trace.recordRun(root, realpathSync(run.workspace.cwd), run.shown, {
    exitCode: 0, incomplete: null,
    // Vite+ looks at each output too: only a task that read one depends on it. A tool that reads what it generated
    // last time (`tsc -b`) starts over without it.
    reads: [...planned.filter(path => !wrote.has(path)), ...tasks.reads].filter(path => !vitePlusOwn(path, wrote) && !generated.includes(path)),
    readDirs: [...vitePlus.readDirs, ...tasks.readDirs],
    writes: tasks.writes.filter(path => !vitePlusOwn(path, wrote)), generated,
  }, before, secretWrites, false, run.held)
  if (!record) return "a task installs, removes a file or changes Git's data"
  const changed = Trace.changedWhileRunning(root, record, before)
  if (changed !== undefined) return `'${changed}' changed while it ran`
  return Trace.holdsSecret(secretWrites, root, record) ?? { ...record, env: Object.fromEntries(tasks.env.map(name => [name, Trace.variableDigest(name)])) }
})

/**
 * Runs a script or Vite+ task with `vp run`. A dry run first logs whether each step would
 * hit the cache, and every change behind a miss; at Debug, also the cached run's inputs and
 * outputs. A forced run (`effect-ci run --force`) adds `--no-cache`, so every step runs.
 */
const vitePlusRun = (
  workspace: Workspace,
  name: string,
  cache: boolean,
  // For a `workspace.exec` command: what the plan shows. `alias`: one task of a script that only
  // starts Vite+ tasks, which runs that task directly (no nested-task check).
  adHoc?: { readonly command: string; readonly alias?: boolean; readonly tracer?: string | undefined },
  /** The tasks it depends on ran as steps of their own. */
  dependenciesRan = false,
): Effect.Effect<Workspace, unknown, Runtime | CurrentStep> => Effect.gen(function* () {
  let noCache = (yield* forced) ? " --no-cache" : cache ? " --cache" : ""
  let traced = !(yield* forced)
  const only = dependenciesRan ? " --ignore-depends-on" : ""
  const executing = (yield* currentMode) === "execute"
  const root = Trace.cacheRoot(workspace.cwd)
  // The run plan, as Vite+ sees it now: before the run, what it read last time; after, what it read.
  const readPlan = Effect.tryPromise(async () => (await promisify(execFile)("sh",
    ["-c", `${vp} run --dry-run --json --cache -vv${only} ${shellQuote(name)}`],
    { cwd: workspace.cwd, encoding: "utf8", maxBuffer: 16 * 1024 * 1024, env: inheritedEnvironment() })).stdout)
  let prediction: Supersede.TracedPaths | undefined
  let planned = { commands: 0, tasks: 0 }
  if (executing) {
    // Always -vv: the cached run's inputs show whether its trace can be trusted.
    // In node_modules, so the plan is never an input of the task it describes.
    // One file per task, so parallel steps never read each other's plan.
    const file = `node_modules/.effect-ci-vite-plus-run-plan-${name.replaceAll(/[^\w-]/g, "_")}.json`
    const dryRun = `${vp} run --dry-run --json${noCache} -vv${only} ${shellQuote(name)}`
    // A workspace.exec command is local, and its plan shows only the command itself.
    const asked = Date.now()
    const body = adHoc ? yield* Effect.tryPromise(async () => (await promisify(execFile)("sh", ["-c", dryRun], {
      cwd: workspace.cwd, encoding: "utf8", maxBuffer: 16 * 1024 * 1024,
      env: inheritedEnvironment(),
    })).stdout)
      : yield* workspace.exec(`mkdir -p node_modules && ${dryRun} > ${file}`, { diagnostic: true })
        .pipe(Effect.andThen(workspace.readFile(file)))
    if (body === undefined) return yield* Effect.fail(new WorkflowOperationError(`Vite+ wrote no run plan to ${file}`))
    const lines = yield* Effect.try({ try: () => cacheLog(body), catch: WorkflowOperationError.from }).pipe(
      // Log which vp ran: a stale global one is the usual cause of an unreadable plan.
      Effect.tapError(() => workspace.exec(`PATH="$PWD/node_modules/.bin:$PATH"; command -v vp; vp --version`,
        { diagnostic: true, [uncached]: true }).pipe(Effect.ignore)),
      Effect.mapError(error => new WorkflowOperationError(`${error.message}. effect-ci runs node_modules/.bin/vp, else the global vp, ` +
        "and needs Vite+ 1.8 or later; the diagnostic log shows which vp ran", { cause: error })))
    for (const line of lines) yield* line.level === "Info" ? Effect.logInfo(line.message) : Effect.logDebug(line.message)
    prediction = planInputs(body, root)
    recordCall("ask Vite+ what changed", asked, Date.now(), yield* CurrentStep)
    const why = noCache === " --no-cache" ? undefined : planWhy(body, root)
    if (why) recordWhy(yield* CurrentStep, why)
    planned = plannedTasks(body)
    const untraced = traced ? untracedHits(body) : []
    if (untraced.length > 0) {
      // fspy can miss every read of some tools (TypeScript 7.0's `tsc` on macOS), so a hit that read no project
      // files may be stale: run without the cache. Vite+ has no public way to drop one task's entry, and a run
      // with --no-cache records nothing, so the entry stays until `vp cache clean`: the warning says so.
      // A command such as `echo` reads no files by design, so only a script's trace is suspicious.
      const message = `vite+ ${untraced.join(", ")}: the cached run read no project files, so running without the cache. ` +
        "Once Vite+ can trace the tool (TypeScript 7.1 or later for `tsc` on macOS), run `vp cache clean` once to cache it again"
      yield* Effect.logWarning(message)
      noCache = " --no-cache"
      traced = false
    }
  }
  const shown = adHoc?.command ?? `vp run ${name}`
  const node = (yield* Runtime).nodes.get(yield* CurrentStep)
  let printed = { stdout: "", stderr: "" }
  const once = (flags: string, trace: boolean) => workspace.exec(`${vp} run${flags}${only} ${shellQuote(name)}`, {
    ...(trace ? { trace: { tool: "vite-plus", task: name } } : { [uncached]: true }),
    [displayedCommand]: shown,
    [vitePlusTasks]: true,
    // The summary says what Vite+ reused: in its own words, since a dry run can't always tell.
    [commandPrinted]: ({ stdout, stderr }) => {
      printed = { stdout: presentCacheHits(stdout), stderr }
      if (node && planned.tasks) node.tasks = { reused: (node.tasks?.reused ?? 0) + reusedTasks(stdout, planned), total: (node.tasks?.total ?? 0) + planned.tasks }
    },
  })
  const replay = yield* ownReplay, mark = replay?.commands.length ?? 0, uncachedBefore = replay?.uncached ?? true
  /** Runs it once. A cached pass gives the step its record, so an unchanged step starts no `vp` next time. */
  const recorded = (flags: string, trace: boolean) => Effect.gen(function* () {
    // Only on a person's machine: Vite+ doesn't say which variables were unset, and a CI's pass must be right without `--force`.
    if (!executing || !replay || !adHoc?.tracer || flags !== " --cache" || !Trace.bestEffort()) return yield* once(flags, trace)
    const secretWrites = yield* SecretWrites, before = Trace.beforeRun(root), held = Trace.heldBefore(secretWrites, root, before)
    const result = yield* once(flags, trace)
    const ended = Date.now()
    const record = yield* vitePlusRecord({ root, workspace, name, shown, tracer: adHoc.tracer, before, held, secretWrites })
    recordCall("keep what it read", ended, Date.now(), yield* CurrentStep)
    if (typeof record === "string") yield* Effect.logInfo(`${shown}: not cached: ${record}`)
    else {
      replay.uncached = uncachedBefore
      replay.commands.push(ran({ root, record, ...printed }))
      yield* noteWrites(Object.keys(record.outputs))
      yield* checkReads(Object.keys(record.files), message => new WorkflowOperationError(message)).pipe(Effect.orDie)
    }
    return result
  })
  // Superseded by its inputs like a traced command (see supersedeByInputs): Vite+'s plan says what it read.
  const run = (flags: string, trace: boolean) => !executing ? once(flags, trace) : supersedeByInputs({
    root, label: shown, prediction,
    attempt: recorded(flags, trace).pipe(Effect.map(result => ({ result,
      reads: flags === " --cache"
        ? readPlan.pipe(Effect.map(body => planInputs(body, root)), Effect.orElseSucceed(() => prediction))
        : Effect.succeed(prediction) }))),
    // Vite+ fingerprints a task's inputs after it ran, so it cached this pass for files that changed
    // while it ran. It can't drop one task's entry: clear its cache, so no run replays that pass.
    stale: (rerun) => Effect.sync(() => {
      if (!replay) return
      if (rerun) replay.commands.length = mark
      else replay.uncached = true
    }).pipe(Effect.andThen(flags !== " --cache" ? Effect.void : Effect.logWarning(
      `${shown}: its inputs changed while it ran, and Vite+ cached the run for the new files: clearing the Vite+ cache (vp cache clean)`,
    ).pipe(Effect.andThen(Effect.tryPromise(() => promisify(execFile)("sh", ["-c", `${vp} cache clean`],
      { cwd: workspace.cwd, env: inheritedEnvironment() })).pipe(Effect.ignore))))),
  })
  if (!adHoc || adHoc.alias || noCache === " --no-cache") return yield* run(noCache, traced)
  // A cached `vp run` or `vpr` started inside a traced task can't spawn its own task on macOS
  // (Vite+ 1.9 and earlier): known from the script, it runs once without the cache, and says why.
  // Never retry a run that broke partway: it already did its work.
  const nested = nestedTaskReason(workspace.cwd, adHoc.command)
  if (nested) {
    yield* Effect.logWarning(`${adHoc.command}: not cached: ${nested}`)
    return yield* run(" --no-cache", false)
  }
  return yield* run(noCache, traced).pipe(Effect.tapError(error =>
    error instanceof CommandError && Trace.vitePlusNestedSpawn.test(`${error.output?.stdout}${error.output?.stderr}`)
      ? Effect.logWarning(`vite+ ${adHoc.command}: not cached (untraceable): it started a cached Vite+ task inside a traced command`)
      : Effect.void))
})

/**
 * Runs a command under fspy and records the files it touched (see trace.ts), for its step to
 * replay as a whole (see step-replay.ts).
 */
const traceExec = (workspace: Workspace, command: string, tracer: string, bindings?: CommandBindings, declared?: Readonly<Record<string, string>>, label = command): Effect.Effect<Workspace, CommandFailure, Runtime | CurrentStep> =>
  Effect.gen(function* () {
    const shown = { [uncached]: true, [displayedCommand]: label, ...(bindings ? { [boundEnv]: bindings } : {}), ...(declared ? { [declaredEnv]: declared } : {}) } as const
    if ((yield* currentMode) !== "execute") return yield* workspace.exec(command, shown)
    const runtime = yield* Runtime
    const stepId = yield* CurrentStep
    const replay = yield* ownReplay
    const root = Trace.cacheRoot(workspace.cwd)
    const cwd = realpathSync(workspace.cwd)
    const env = inheritedEnvironment()
    const key = Trace.traceKey(root, cwd, command)
    // Known before it runs: from the command itself, or because an earlier run found it untraceable
    // with this program and tracer. A forced run honors both: untraceability is not a cached result.
    const untraceable = Trace.untraceableKey(root, cwd, command, env, tracer)
    const known = knownUntraceable(cwd, label)
    if (known || Trace.foundUntraceable(root, untraceable)) {
      if (bindings) Trace.unseenWrites(yield* SecretWrites, root)
      recordNotKept(stepId, known ?? "a command it runs can't be traced")
      yield* Effect.logInfo(`${label}: not cached (untraceable)${known ? `: ${known}` : ""}`)
      if (replay) replay.uncached = true
      return yield* runtime.execute(stepId, workspace, command, shown)
    }
    const record = (yield* forced) ? undefined : Trace.readRecord(root, key)
    Trace.ensureCacheDirectory(root)
    // Everything this command adds to the step's replay record: a rerun replaces it.
    const mark = replay?.commands.length ?? 0
    return yield* supersedeByInputs({
      root, label,
      prediction: record ?? Trace.readRecord(root, key),
      attempt: traceRun(workspace, command, tracer, root, cwd, key, untraceable, bindings, declared, label)
        .pipe(Effect.map(({ result, record }) => ({ result, reads: Effect.succeed(record) }))),
      // Its record would describe files it never read.
      stale: (rerun) => Effect.sync(() => {
        Trace.removeRecord(root, key)
        if (!replay) return
        // A rerun on the new commit is the step's result: only a result that stands for the old one can't replay.
        if (rerun) replay.commands.length = mark
        else replay.uncached = true
      }),
    })
  })

/**
 * Runs a check, and supersedes it by its inputs when a new commit lands while it runs (see
 * supersede.ts). `prediction` is what it read last time; `attempt` runs it once and then says what
 * it really read; `stale` is told when a finished run's reads changed under it, and whether it reruns.
 * Outside a branch (detached, or no Git), it just runs.
 */
const supersedeByInputs = <A, E, R>(options: {
  readonly root: string
  readonly label: string
  readonly prediction: Supersede.TracedPaths | undefined
  readonly attempt: Effect.Effect<{ readonly result: A; readonly reads: Effect.Effect<Supersede.TracedPaths | undefined, never, R> }, E, R>
  readonly stale: (rerun: boolean) => Effect.Effect<void, never, R>
}): Effect.Effect<A, E, R> => Effect.gen(function* () {
  const { root, label: command } = options
  const changedInput = (reads: Supersede.TracedPaths | undefined, changes: Supersede.CommitChanges) => {
    try {
      return Supersede.changedInput(reads && Trace.throughLinks(root, reads), changes)
    } catch {
      return "a link that can't be followed"
    }
  }
  // A new commit that lands while this runs supersedes it only when it changed its inputs, and never on
  // the protected default branch.
  // Inside a host's trace the host supersedes, and reading Git here would tie the check to its commit.
  if (Trace.tracedEnvironment()) return (yield* options.attempt).result
  const branch = Supersede.currentBranch(root)
  let prediction = options.prediction
  for (let started = Supersede.headCommit(root); ;) {
    if (!branch || !started) return (yield* options.attempt).result
    const startedOn = started
    let current = startedOn
    const watch = Effect.gen(function* () {
      for (;;) {
        yield* Effect.sleep(supersedePoll)
        const head = Supersede.headCommit(root)
        if (!head || head === current) continue
        if (branch.protected) {
          yield* Effect.logInfo(`${command}: ${Supersede.short(head)} landed on ${branch.name}, the protected branch: never cancelled, keeps running for ${Supersede.short(startedOn)}`)
        } else {
          const input = changedInput(prediction, Supersede.commitChanges(root, current, head))
          if (input !== undefined) return { head, input }
          yield* Effect.logInfo(`${command}: ${Supersede.short(head)} landed on ${branch.name}, inputs unchanged: keeps running for ${Supersede.short(head)}`)
        }
        current = head
      }
    })
    const raced = yield* Effect.raceFirst(
      options.attempt.pipe(Effect.map(done => ({ done }))),
      watch.pipe(Effect.map(superseded => ({ superseded }))))
    if ("superseded" in raced) {
      const { head, input } = raced.superseded
      // Cancelled late, it may have finished and cached its pass for the new commit's files (Vite+
      // fingerprints after the run): the rerun must not replay it.
      yield* options.stale(true)
      yield* Effect.logInfo(`${command}: superseded by ${Supersede.short(head)}: '${input}' changed, cancelled and rerunning on ${Supersede.short(head)}`)
      started = head
      continue
    }
    // A commit that landed after the last look, before it finished, counts too.
    const last = Supersede.headCommit(root)
    if (last && last !== current) current = last
    if (current === startedOn) return raced.done.result
    // Commits landed while it ran: check its real reads against everything they changed.
    const reads = yield* raced.done.reads
    const input = changedInput(reads, Supersede.commitChanges(root, startedOn, current))
    if (input === undefined) {
      yield* Effect.logInfo(`${command}: passed on ${Supersede.short(startedOn)}, counts for ${Supersede.short(current)}: inputs unchanged`)
      return raced.done.result
    }
    yield* options.stale(!branch.protected)
    if (branch.protected) {
      yield* Effect.logInfo(`${command}: passed on ${Supersede.short(startedOn)}; ${Supersede.short(current)} changed '${input}', so ${Supersede.short(current)} needs its own run`)
      return raced.done.result
    }
    yield* Effect.logInfo(`${command}: read '${input}', which ${Supersede.short(current)} changed: rerunning on ${Supersede.short(current)}`)
    prediction = reads
    started = current
  }
})

/** Said once by a process, however many commands it runs. */
let saidCannotStart = false

/** How often a running traced command checks for a new commit. */
const supersedePoll = Duration.millis(500)

/** One traced run of a command: its result and the record it stored, if any. */
const traceRun = (workspace: Workspace, command: string, tracer: string, root: string, cwd: string, key: string, untraceable: string, bindings?: CommandBindings, declared?: Readonly<Record<string, string>>, label = command) =>
  Effect.gen(function* () {
    const runtime = yield* Runtime
    const stepId = yield* CurrentStep
    const replay = yield* ownReplay
    const secretWrites = yield* SecretWrites
    const base = join(Trace.cacheDirectory(root), key)
    const shown = { [uncached]: true, [displayedCommand]: label, ...(bindings ? { [boundEnv]: bindings } : {}), ...(declared ? { [declaredEnv]: declared } : {}) } as const
    const run = `${base}.run.json`
    const traced = runtime.execute(stepId, workspace,
      `EFFECT_CI_TRACED=1 ${shellQuote(tracer)} ${shellQuote(run)} sh -c ${shellQuote(command)}`, shown)
    const before = Trace.beforeRun(root), held = Trace.heldBefore(secretWrites, root, before)
    if (bindings) Trace.secretGiven(secretWrites, root)
    // The tracer didn't start, so nothing ran yet: this is the command's one execution.
    const untraced = (note: Effect.Effect<void>) => note.pipe(
      Effect.tap(() => Effect.sync(() => { if (bindings) Trace.unseenWrites(secretWrites, root, before.at) })),
      Effect.andThen(runtime.execute(stepId, workspace, command, shown)),
      Effect.map(result => ({ result, retried: true })))
    // The command ran traced and broke partway: its result stands, and the next run with this
    // program and tracer runs it untraced. Never run it again here: it already did its work.
    const broke = (error: CommandFailure, reason: string) => Effect.sync(() => {
      Trace.rememberUntraceable(root, untraceable)
      if (replay) replay.uncached = true
    }).pipe(Effect.andThen(Effect.logWarning(`${label}: not cached (untraceable): ${reason}`)), Effect.andThen(Effect.fail(error)))
    const outcome = yield* traced.pipe(
      Effect.map(result => ({ result, retried: false })),
      Effect.catch(error => {
        if (bindings) Trace.unseenWrites(secretWrites, root, before.at)
        const output = error instanceof CommandError ? `${error.output?.stdout}${error.output?.stderr}` : ""
        // The trace started inside another one, and the environment didn't say so: nothing ran yet.
        if (error instanceof CommandError && error.exitCode === 127 && Trace.alreadyTraced.test(output))
          return untraced(Effect.logInfo(`${label}: ${Trace.nestedTraceNote}`))
        // The command started a cached `vp` task, which Vite+ 1.9 and earlier can't run inside a trace.
        if (Trace.vitePlusNestedSpawn.test(output))
          return broke(error, "Vite+ 1.9 and earlier can't run a cached task inside a traced command; the next run runs it untraced")
        // A failed command is never cached: a step that tolerates it can't replay.
        if (replay) replay.uncached = true
        return Effect.fail(error)
      }),
    )
    if (outcome.retried) {
      if (replay) replay.uncached = true
      return { result: outcome.result, record: undefined }
    }
    const result = outcome.result, ended = Date.now()
    const trace = Trace.rawTrace(readFileSync(run, "utf8"))
    const named = (paths: ReadonlyArray<string>) => paths.map(path => relative(root, resolve(cwd, path)))
    yield* noteWrites(named(trace.writes))
    yield* checkReads(named(trace.reads), message => new WorkflowOperationError(message)).pipe(Effect.orDie)
    const reads = Trace.recordRun(root, cwd, label, trace, before, secretWrites, !!bindings, held)
    const changed = reads && Trace.changedWhileRunning(root, reads, before)
    const secret = reads && Trace.holdsSecret(secretWrites, root, reads)
    const next = changed === undefined && secret === undefined ? reads : undefined
    // Stored as the run printed it: a replay must never show a secret, even one rotated since.
    const redact = redactBound(bindings)
    const captured = (stream: string) => existsSync(`${run}.${stream}`) ? redact(readFileSync(`${run}.${stream}`, "utf8")) : ""
    replay?.commands.push(ran({ root, record: next, stdout: captured("stdout"), stderr: captured("stderr") }))
    for (const stream of ["stdout", "stderr"]) rmSync(`${run}.${stream}`, { force: true })
    recordCall("keep what it read", ended, Date.now(), stepId)
    if (next) {
      Trace.writeRecord(root, key, next)
    } else {
      const reason = changed !== undefined ? `'${changed}' changed while it ran` : secret ?? Trace.uncacheable(root, trace, before, bindings ? undefined : command) ?? Trace.incompleteText(trace) ?? "it read nothing in the checkout"
      recordNotKept(stepId, reason)
      // It runs again every time: said without --verbose.
      yield* (secret !== undefined && changed === undefined ? Effect.logWarning : Effect.logInfo)(`${label}: not cached: ${reason}`)
    }
    return { result, record: reads }
  })

/**
 * In a Vite+ project, runs a package.json script as a cached Vite+ script, so Vite+ expands the
 * `vp run` or `vpr` inside it. Any other command, such as `cf deploy`, is traced like it is
 * without Vite+: it replays while the files it read, such as the build output, are unchanged.
 */
const vitePlusExec = (workspace: Workspace, command: string, tracer: string | undefined, display?: string): Effect.Effect<Workspace, CommandFailure, Runtime | CurrentStep> =>
  Effect.gen(function* () {
    const script = (yield* currentMode) === "execute" ? packageScript(workspace.cwd, command) : undefined
    // A script that only starts Vite+ tasks runs those tasks, each cached and traced.
    const tasks = script ? aliasTasks(workspace.cwd, script) : undefined
    if (tasks) {
      // The plan shows the command the workflow wrote (`pnpm lint`), not the task it starts.
      for (const task of tasks) yield* vitePlusRun(workspace, task, true, { command, alias: true, tracer })
      return workspace
    }
    if (script) return yield* vitePlusRun(workspace, script, true, { command, tracer })
    if (tracer) return yield* traceExec(workspace, command, tracer, undefined, undefined, display)
    return yield* workspace.exec(command, { [uncached]: true, ...(display === undefined ? {} : { [displayedCommand]: display }) })
  }).pipe(Effect.catchIf(
    (error): error is CommandFailure => error instanceof CommandError || error instanceof CommandCheckpointError || error instanceof CommandExecutionError,
    error => Effect.fail(error),
    error => Effect.die(error)))

export class ToolchainError extends Error {
  readonly _tag = "ToolchainError"
  readonly cwd: string

  constructor(cwd: string, message: string) {
    super(message)
    this.cwd = cwd
  }
}

export interface NodeToolchain {
  readonly version: string
  readonly workspace: Workspace
  readonly exec: (
    command: string,
  ) => Effect.Effect<Workspace, CommandFailure, Runtime | CurrentStep>
}

export interface MiseInstallOptions {
  readonly locked?: boolean
}

export interface MiseToolchain {
  readonly workspace: Workspace
  readonly install: (
    options?: MiseInstallOptions,
  ) => Effect.Effect<Workspace, CommandFailure, Runtime | CurrentStep>
  readonly exec: (
    command: string,
  ) => Effect.Effect<Workspace, CommandFailure, Runtime | CurrentStep>
}

const miseEnvironment = [
  "MISE_DATA_DIR=.effect-ci/cache/mise/data",
  "MISE_CACHE_DIR=.effect-ci/cache/mise/cache",
].join(" ")

const nodeVersion = (packageJson: string | undefined): string | undefined => {
  if (!packageJson) return undefined

  const value = JSON.parse(packageJson) as {
    readonly devEngines?: {
      readonly runtime?: ReadonlyArray<{
        readonly name?: string
        readonly version?: string
      }> | {
        readonly name?: string
        readonly version?: string
      }
    }
  }
  const runtime = Array.isArray(value.devEngines?.runtime)
    ? value.devEngines.runtime[0]
    : value.devEngines?.runtime

  return runtime?.name === "node" ? runtime.version : undefined
}

const resolveNode = (
  workspace: Workspace,
): Effect.Effect<string, ToolchainError, Runtime | CurrentStep> =>
  Effect.gen(function* () {
    let version: string | undefined

    for (const path of [".node-version", ".nvmrc"]) {
      const contents = yield* workspace.readFile(path)

      if (contents) {
        version = contents.trim()
        break
      }
    }

    version ??= nodeVersion(yield* workspace.readFile("package.json"))

    if (!version) {
      return yield* Effect.fail(new ToolchainError(
        workspace.cwd,
        "Could not find a Node.js version in .node-version, .nvmrc, or package.json#devEngines.runtime",
      ))
    }

    if (!/^[a-zA-Z0-9][a-zA-Z0-9._+*/-]*$/.test(version)) {
      return yield* Effect.fail(new ToolchainError(
        workspace.cwd,
        `Invalid Node.js version request: ${version}`,
      ))
    }

    return version
  }).pipe(
    Effect.provideService(OwnLookup, true),
    Effect.mapError((error) => error instanceof ToolchainError
      ? error
      : new ToolchainError(workspace.cwd, String(error))),
  )

const node = (
  workspace: Workspace,
): Effect.Effect<NodeToolchain, ToolchainError | CommandFailure, Runtime | CurrentStep> =>
  Effect.gen(function* () {
    const version = yield* resolveNode(workspace)
    const tool = `node@${version}`
    const installed = yield* workspace.exec(`${miseEnvironment} mise --yes install ${tool}`, { [uncached]: true })
    return {
      version,
      workspace: installed,
      exec: (command: string) => installed.exec(
        `${miseEnvironment} mise exec ${tool} -- ${command}`,
        { [uncached]: true },
      ),
    }
  })

const mise = (
  workspace: Workspace,
): Effect.Effect<MiseToolchain, ToolchainError, Runtime | CurrentStep> =>
  Effect.gen(function* () {
    const configurations = ["mise.toml", ".mise.toml", ".tool-versions"]
    let configured = false

    for (const path of configurations) {
      if (yield* workspace.exists(path).pipe(Effect.provideService(OwnLookup, true))) {
        configured = true
        break
      }
    }

    if (!configured) {
      return yield* Effect.fail(new ToolchainError(
        workspace.cwd,
        `Could not find a Mise configuration (${configurations.join(", ")})`,
      ))
    }

    return {
      workspace,
      install: (options?: MiseInstallOptions) => workspace.exec(
        `${miseEnvironment} mise --yes${options?.locked ? " --locked" : ""} install`,
        { [uncached]: true },
      ),
      exec: (command: string) => workspace.exec(
        `${miseEnvironment} mise exec -- ${command}`,
        { [uncached]: true },
      ),
    }
  }).pipe(
    Effect.mapError((error) => error instanceof ToolchainError
      ? error
      : new ToolchainError(workspace.cwd, String(error))),
  )

const turbo = (workspace: Workspace) => Effect.gen(function* () {
  const runtime = yield* Runtime
  const owner = yield* CurrentStep
  const dependencies = [...runtime.edges]
    .filter(edge => edge.startsWith(`${owner}->`))
    .map(edge => edge.slice(owner.length + 2))
  return makeTurboToolchain(workspace, owner, Effect.gen(function* () {
    const current = yield* CurrentStep
    // The steps it makes work in the workspace its caller handed it.
    giveWorkspace(runtime, current, workspace)
    for (const dependency of dependencies) yield* runtime.addDependency(current, dependency)
  }))
})

export const Toolchain = { node, resolveNode, mise, turbo } as const

export interface SourceService {
  /** Acquire the repository and immutable revision selected by the initiating event. */
  readonly checkout: Effect.Effect<Workspace, unknown>
  /** Provider-neutral provenance for logs, evidence, and cache identity. */
  readonly reference?: SourceReference
  /** Optional provider diff (including non-Git sources). Missing knowledge runs work. */
  readonly changes?: (comparison?: SourceComparison) => Effect.Effect<SourceChanges, unknown>
}

/** A destination-scoped read capability, not a cache or permission to publish. */
export interface WorkspaceChangeProvider {
  readonly changed: (request: {
    readonly workflowId: string
    readonly stepId: string
    readonly workspace: Workspace
    readonly patterns: ReadonlyArray<string>
  }) => Effect.Effect<boolean | undefined, unknown>
}

type CheckoutOptions = { readonly directory: string }
type WorkflowSource = Omit<SourceQueries, "checkout"> & { readonly checkout: (options?: CheckoutOptions) => SourceService["checkout"] }

const workflowSource = (queries: SourceQueries): WorkflowSource => ({
  ...queries,
  checkout: (options?: CheckoutOptions) => options
    ? Effect.map(queries.checkout, workspace => workspace.directory(options.directory))
    : queries.checkout,
})

export class Source extends Context.Service<Source, WorkflowSource>()(
  "@effect-ci/Source",
) {}

/** The source as a step sees it. What changed depends on the commits compared, which the event names;
 * `unnamed` hears a comparison with whatever the remote's default branch is now. */
const comparedSource = (run: RuntimeShape, stepId: string, source: WorkflowSource, read: (field: string) => void, unnamed: () => void): WorkflowSource => {
  const compare = <A, E>(answer: (comparison?: SourceComparison) => Effect.Effect<A, E>) => (comparison?: SourceComparison) => Effect.suspend(() => {
    for (const field of ["sha", "dirty", "comparison"]) read(field)
    if (!comparison && source.reference?.kind === "local") unnamed()
    return answer(comparison)
  })
  return { ...source, checkout: givenCheckout(run, stepId, source), changes: compare(source.changes), changed: (patterns, comparison) => compare(selected => source.changed(patterns, selected))(comparison) }
}

const givenCheckout = (run: RuntimeShape, stepId: string, source: WorkflowSource): WorkflowSource["checkout"] => options =>
  Effect.tap(source.checkout(options), workspace => Effect.map(Effect.serviceOption(CurrentStep),
    // The step that checks out, whoever yielded the source.
    step => madeWorkspace(run, step._tag === "Some" ? step.value : stepId, workspace)))

const compared = (comparison?: SourceComparison) => comparison ? `, ${JSON.stringify(comparison)}` : ""

/** The source as the workflow sees it: a step it makes afterwards may hold each answer. The commits
 * compared are an answer only where the workflow looks at them, so a new commit alone changes nothing. */
const askedSource = (run: RuntimeShape, source: WorkflowSource, heard: (question: string, answer: unknown) => void): WorkflowSource => ({
  ...source,
  checkout: givenCheckout(run, "$workflow", source),
  changed: (patterns, comparison) => source.changed(patterns, comparison).pipe(
    Effect.tap(answer => Effect.sync(() => heard(`source.changed(${JSON.stringify(patterns)}${compared(comparison)})`, answer)))),
  changes: comparison => source.changes(comparison).pipe(Effect.map(answer => {
    const question = `source.changes(${compared(comparison).slice(2)})`
    if (answer.status !== "known") { heard(question, answer); return answer }
    const { base, head, ...rest } = answer
    heard(question, rest)
    return { ...rest,
      get base() { heard(`${question}.base`, base); return base },
      get head() { heard(`${question}.head`, head); return head } }
  })),
})

const localSource: SourceService = {
  checkout: Effect.sync(() => Workspace.local(process.cwd())),
  reference: { kind: "local", path: process.cwd() },
}

/** A command that runs right before another, without its secrets. The other one doesn't start when it fails. */
export interface CommandBefore {
  readonly command: string
  readonly workspace: Workspace
  /** Told what it printed, once it passed. */
  readonly printed?: (output: { readonly stdout: string; readonly stderr: string }) => void
}

export interface CommandExecutionRequest {
  /** Only from an executor that `runsBefore`. A failure is that command's own CommandError. */
  readonly before?: CommandBefore
  readonly bindings?: CommandBindings
  /** What started the run, by variable, where the step declares it. Not secret. */
  readonly declared?: Readonly<Record<string, string>>
  /** The host's secrets this command is granted, by name. An executor gives it no other. */
  readonly secrets?: ReadonlyArray<string>
  /** What the run's questions answered, given to it: JSON, by step. */
  readonly answers?: Readonly<Record<string, string>>
  readonly command: string
  /** What the run's output shows for it, when `command` is wrapped. */
  readonly shown?: string
  /** Position in the action, including commands reused by a check-cache layer. */
  readonly commandIndex?: number
  /** Its process here, once it runs: a local executor says so, for `ci profile`. */
  readonly onStart?: (pid: number) => void
  /** It printed something, though a command with a secret shows it only at its end. */
  readonly onHeard?: () => void
  readonly onOutput: (stream: "stdout" | "stderr", text: string) => void
  readonly options: WorkflowStepConfig
  readonly stepId: string
  readonly workflowId: string
  readonly workspace: Workspace
}

export interface CommandExecutionResult {
  readonly exitCode: number
  readonly stderr: string
  readonly stdout: string
}

export interface CommandExecutor {
  /** Opt in only when bindings are isolated and scrubbed before reporting or storage. */
  readonly supportsEnv?: boolean
  /**
   * The executor maps retry and timeout options to its native runtime. When
   * omitted, Effect applies the policy around the complete action body.
   */
  readonly handlesStepOptions?: boolean
  /** Told the size of each step's Container (`CI.container`) as its body starts, before it reads a file or runs a
   * command. Undefined: the host's own. Called again on every replay. */
  readonly prepareStep?: (stepId: string, container: ContainerSize | undefined) => void
  /** Whether it runs a request's `before` itself, in one go with the command. Else it gets that as a request of its own. */
  readonly runsBefore?: (stepId: string) => boolean
  readonly execute: (
    request: CommandExecutionRequest,
  ) => Effect.Effect<CommandExecutionResult, CommandFailure>
}

export interface CheckCacheRequest {
  /** Sorted names only. A rotation is not a change to the check's inputs. */
  readonly envNames?: readonly string[]
  readonly command: string
  readonly event: Event
  readonly stepId: string
  /** What the command reports about its reads, when a tool traces them. */
  readonly trace?: CommandTrace
  readonly workflowId: string
  readonly workspace: Workspace
}

/**
 * Runner policy for reusing a passing command with the same exact inputs. It is asked about
 * every command of every step but a `CI.always` one, so it must only verify a pass whose
 * skipping leaves the workspace as running it would: one that wrote no files, or a step the
 * runner itself enrolled. A pass that wrote files runs again through Vite+, whose cache
 * restores what it wrote.
 */
export interface CheckCache {
  readonly lookup: (request: CheckCacheRequest) => Effect.Effect<boolean, unknown>
  /** Called only after successful execution. The result is the runner's output,
   * never an action-provided assertion. Older read-only adapters may ignore it. */
  readonly record: (request: CheckCacheRequest, result?: CommandExecutionResult) => Effect.Effect<void, unknown>
}

export interface StepResultCacheRequest {
  readonly event: Event
  readonly stepId: string
  readonly workflowId: string
}

/** Host-owned reuse of completed computation, including its returned artifacts.
 * Enrollment, input verification and value hydration belong to the adapter.
 * An absent result is a miss; { value: undefined } is a valid stored result.
 * Never enroll external writes, deployments or approval decisions.
 */
export interface StepResultCache {
  readonly lookup: (request: StepResultCacheRequest) => Effect.Effect<{ readonly value: unknown } | undefined, unknown>
  /** Called after successful execution and workspace commit, never before. */
  readonly record: (request: StepResultCacheRequest, value: unknown) => Effect.Effect<void, unknown>
}

/** `work`'s time under `name`, for `ci profile` (internal.ts `recordCall`). */
const recorded = <A, E, R>(name: string | undefined, stepId: string, work: Effect.Effect<A, E, R>, script?: (passed: boolean) => Promise<CallScript | undefined>) => name === undefined ? work : Effect.suspend(() => {
  const began = Date.now()
  return Effect.onExit(work, exit => {
    const ended = Date.now()
    return script === undefined ? Effect.sync(() => recordCall(name, began, ended, stepId))
      : Effect.promise(() => script(Exit.isSuccess(exit)).catch(() => undefined).then(found => recordCall(name, began, ended, stepId, found)))
  })
})
const quietly = <A>(work: () => A) => { try { return work() } catch { return undefined } }
const shortScript = (text: string) => text.length > 1000 ? `${text.slice(0, 1000)} …` : text
// Optional cache availability must not become a business failure or a false hit.
// Suspend the callback too: adapters can throw before returning an Effect.
// Cancellation, unlike an outage, must still stop the caller.
const cacheOrElse = <A>(operation: () => Effect.Effect<A, unknown>, fallback: A) =>
  Effect.suspend(operation).pipe(Effect.catchCause(cause => Cause.hasInterrupts(cause)
    ? Effect.failCause(Cause.fromReasons<never>(cause.reasons.filter(Cause.isInterruptReason)))
    : Effect.succeed(fallback)))

export interface WorkspaceFileSystem {
  readonly exists: (
    workspace: Workspace,
    path: string,
    stepId: string,
  ) => Effect.Effect<boolean, unknown>
  readonly readFile: (
    workspace: Workspace,
    path: string,
    stepId: string,
  ) => Effect.Effect<string | undefined, unknown>
}

const localWorkspaceFileSystem: WorkspaceFileSystem = {
  exists: (workspace, path) => Effect.sync(() => existsSync(join(workspace.cwd, path))),
  readFile: (workspace, path) => Effect.try({
    try: () => {
      const target = join(workspace.cwd, path)

      return existsSync(target) ? readFileSync(target, "utf8") : undefined
    },
    catch: WorkflowOperationError.from,
  }),
}

export interface WorkspacePersistence {
  readonly commit: (request: {
    readonly stepId: string
    readonly workflowId: string
    readonly workspace: Workspace
  }) => Effect.Effect<Workspace, unknown>
  readonly checkpoint: (request: {
    readonly name: string
    readonly stepId: string
    readonly workflowId: string
    readonly workspace: Workspace
  }) => Effect.Effect<WorkspaceCheckpointHandle, unknown>
  readonly restore: (request: {
    readonly checkpoint: WorkspaceCheckpoint
    readonly stepId: string
    readonly workflowId: string
  }) => Effect.Effect<Workspace, unknown>
}

/** Without a runner, workspaces are directories on this machine, as in a GitHub job.
 * Actions commit nothing; `checkpoint` copies the directory when asked and `restore`
 * returns a fresh copy of it, so writes after either never change the saved revision. */
const makeLocalWorkspacePersistence = () => {
  const provider = "local-directory"
  const saved = new Set<string>()
  let root: string | undefined
  const copy = (from: string) => {
    root ??= mkdtempSync(join(tmpdir(), "effect-ci-checkpoints-"))
    const target = join(root, globalThis.crypto.randomUUID())
    cpSync(from, target, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true, mode: fsConstants.COPYFILE_FICLONE })
    return target
  }
  const persistence: WorkspacePersistence = {
    commit: ({ workspace }) => Effect.succeed(workspace),
    checkpoint: ({ workspace, name }) => Effect.try({
      try: () => {
        if (workspace.kind !== "local") throw new Error(`Cannot checkpoint "${name}": this runner has no workspace persistence for its workspaces`)
        const value = copy(workspace.cwd)
        saved.add(value)
        return { provider, value }
      },
      catch: WorkflowOperationError.from,
    }),
    restore: ({ checkpoint }) => Effect.try({
      try: () => {
        const { handle } = checkpoint
        if (handle.provider !== provider || typeof handle.value !== "string" || !saved.has(handle.value))
          throw new Error(`Cannot restore checkpoint "${checkpoint.name}": this run did not save it`)
        return Workspace.local(copy(handle.value))
      },
      catch: WorkflowOperationError.from,
    }),
  }
  return { persistence, dispose: () => { if (root) rmSync(root, { recursive: true, force: true }) } }
}

export interface Workflow<A> extends Pipeable {
  readonly id: string
  readonly effect: Effect.Effect<A, unknown, Runtime | CurrentStep | WorkflowEvent | Approval>
  /** `yield* other` runs another workflow's goals inside this one. */
  readonly [Symbol.iterator]: Effect.Effect<A, unknown, Runtime | CurrentStep | WorkflowEvent | Approval>[typeof Symbol.iterator]
}

/** Runner-owned reusable workspace cache policy. */
export interface WorkspaceCachePolicy {
  readonly key: string
  readonly keyFiles: ReadonlyArray<string>
  readonly paths: ReadonlyArray<string>
}

export type SourceReference =
  | {
      readonly kind: "artifact"
      readonly digest: string
      readonly name: string
    }
  | {
      readonly kind: "durable_object"
      readonly id: string
      readonly revision: string
    }
  | {
      readonly kind: "git"
      readonly repository: string
      readonly revision: string
    }
  | {
      readonly kind: "local"
      readonly path: string
      readonly revision?: string
    }
  | {
      readonly kind: "r2"
      readonly bucket: string
      readonly digest: string
      readonly key: string
    }

export class WorkflowEvent extends Context.Service<WorkflowEvent, Event>()(
  "@effect-ci/WorkflowEvent",
) {}

/** A serializable predicate that can be rendered in a plan before it runs. */
export type Condition =
  | { readonly _tag: "event"; readonly oneOf: ReadonlyArray<EventTag | (string & {})> }
  | { readonly _tag: "ref"; readonly oneOf: ReadonlyArray<string> }
  | { readonly _tag: "all"; readonly conditions: ReadonlyArray<Condition> }
  | { readonly _tag: "any"; readonly conditions: ReadonlyArray<Condition> }
  | { readonly _tag: "not"; readonly condition: Condition }

export const Condition = {
  /** Matches event tags, such as `"Push"`, or the name of an `Other` event, such as `"deploy_hook"`. */
  event: (...oneOf: ReadonlyArray<EventTag | (string & {})>): Condition => ({
    _tag: "event",
    oneOf,
  }),
  ref: (...oneOf: ReadonlyArray<string>): Condition => ({
    _tag: "ref",
    oneOf,
  }),
  all: (...conditions: ReadonlyArray<Condition>): Condition => ({
    _tag: "all",
    conditions,
  }),
  any: (...conditions: ReadonlyArray<Condition>): Condition => ({
    _tag: "any",
    conditions,
  }),
  not: (condition: Condition): Condition => ({ _tag: "not", condition }),
} as const

const actionDefinitions = new WeakMap<object, StepDefinition>()

/** The workflow made the step, or its rollback, while it ran: it may hold what an earlier step returned. */
const madeInRun = (definition: StepDefinition | undefined): boolean =>
  !!definition && (definition.inline === true || (!!definition.rollback && madeInRun(actionDefinitions.get(definition.rollback.effect as object))))

/** It is the one step ci.ts made with this id as it loaded, as it made it. */
const asLoaded = (id: string, definition: StepDefinition | undefined): boolean => {
  const step = loadedSteps.get(id)
  return !!step && !!definition && actionDefinitions.get(step) === definition
}

/** `CI.workspace`, or an install: Effect CI's own work, which uses no service of the project. */
const isInstall = (definition: StepDefinition): boolean => definition === actionDefinitions.get(workspace as object) || ownInstalls.has(definition)

/** The workflow provides something to step `id`, or `id` to a step in it that was asked for elsewhere first: only the workflow's code says what each gets. */
const isProvided = (runtime: RuntimeShape, id: string): boolean => {
  const { to } = runtime.provided, inside = new Set([id])
  for (const from of inside) for (const demand of runtime.bodies.get(from) ?? []) if (demand.ask.live) inside.add(demand.id)
  return (to.get(id) ?? []).some(({ parent, services }) => parent === "$workflow" && services.size > 0) ||
    [...inside].some((each) => each !== id && (to.get(each) ?? []).some(({ parent, services }) => inside.has(parent) && differ(services, to.get(each)![0]!.services)))
}

const registerDefinition = (runtime: RuntimeShape, definition: StepDefinition): void => {
  const existing = runtime.definitions.get(definition.id)
  if (existing && existing !== definition &&
      (!definition.identity || existing.identity !== definition.identity)) {
    throw new Error(`Duplicate CI step id: ${definition.id}`)
  }
  if (!existing) runtime.definitions.set(definition.id, definition)
}

/** Events that are not about Git: their payload, not the tree, is what a handler's steps act on. */
const payloadEvents: ReadonlySet<EventTag> = new Set(["FlagChanged", "WorkersAlert", "SlackReaction", "Webhook"])
/** A payload event as a step input (StepReplay.stepKey); undefined for Git events, whose tree is the input. */
const eventInput = (event: Event): string | undefined => {
  if (!payloadEvents.has(event._tag)) return undefined
  const { raw: _raw, ...fields } = event as Event & { readonly raw: unknown }
  return JSON.stringify(fields)
}

let runningWorkflows = 0
/** How many steps were made with an id: `deploy("prod")` and `deploy("staging")` may share one, and the event picks. */
const stepsMade = new Map<string, number>()

const bodyToEffect = <A>(body: StepBody<A>): Effect.Effect<A, unknown, any> => {
  if (Effect.isEffect(body)) return body as Effect.Effect<A, unknown, any>

  return Effect.suspend(() => {
    const result = body()

    if (Effect.isEffect(result)) return result

    if (result && typeof result === "object" && "next" in result) {
      return Effect.gen(() => result as Generator<any, A, any>)
    }

    if (result && typeof result === "object" && "then" in result) {
      return Effect.tryPromise({
        try: () => result as Promise<A>,
        catch: (error) => isTaggedError(error) ? error : WorkflowOperationError.from(error),
      })
    }

    return Effect.succeed(result as A)
  })
}

const validateStepOptions = (id: string, options: StepOptions): void => {
  if ("memory" in options) throw new Error(`CI step ${id}: memory is provided, not an option: .pipe(Effect.provide(CI.container({ memory: "8 GiB" })))`)
  if (options.retries) {
    if (!Number.isInteger(options.retries.limit) || options.retries.limit < 0) {
      throw new Error(`CI step ${id} retry limit must be a non-negative integer`)
    }
    if (typeof options.retries.delay === "number" && options.retries.delay < 0) {
      throw new Error(`CI step ${id} retry delay cannot be negative`)
    }
  }
  if (typeof options.timeout === "number" && options.timeout <= 0) {
    throw new Error(`CI step ${id} timeout must be greater than zero`)
  }
}

/** What a host starts a step's Container with. */
export interface ContainerSize {
  /** From 1 to 12 GiB. A host bills what it provides, used or not. */
  readonly memory: `${number} GiB`
}
type Through = (self: unknown) => unknown
/** What a step is piped through (`deploy.pipe(Effect.provide(…))`) is a new effect, which still runs it. It is noted, so `ci run` finds
 * its export, and `CI.always` and the others take it too. */
const pipes = <E extends object>(step: E): E => Object.defineProperty(step, "pipe", { value: (...through: ReadonlyArray<Through>) =>
  through.reduce<{ readonly made: unknown; readonly by: ReadonlyArray<Through> | undefined }>(({ made, by }, next) => {
    const then = next(made)
    // `CI.always` around such a one noted it. Another that is known is a step, or `CI.when` around one.
    if (Effect.isEffect(then) && pipedSteps.has(then)) return { made: then, by: pipedSteps.get(then)!.through }
    if (!by || !Effect.isEffect(then) || then === made || actionIds.has(then)) return { made: then, by: stepDefinitions.has(then as object) ? [] : undefined }
    pipedSteps.set(then, { step: stepDefinitions.has(made as object) ? made as object : pipedSteps.get(made as object)!.step, through: [...by, next] })
    return { made: then, by: [...by, next] }
  }, { made: step, by: [] }).made })
/** The step `effect` is, or was piped from. */
const stepOf = (effect: object): object => pipedSteps.get(effect)?.step ?? effect
/** `changed` step, piped through what `effect` was. */
const again = <E extends object>(effect: E, changed: E): E => {
  const through = pipedSteps.get(effect)?.through
  return through ? (changed as unknown as { readonly pipe: (...through: ReadonlyArray<Through>) => E }).pipe(...through) : changed
}

/** Undefined: the host's own size (4 GiB on Cloudflare). Also as a step's code starts: a step it asks for runs in its Container anyway,
 * and has no size of its own from that. */
const Container = Context.Reference<ContainerSize | undefined>("@effect-ci/Container", { defaultValue: () => undefined })

const containerLayers = new WeakSet<object>()

/** On a host, `size` counts only where the plan saw it: the Container of this check runs already. */
const enough = (runtime: RuntimeShape, id: string, size: ContainerSize | undefined): Effect.Effect<void, WorkflowPlanError> => {
  const started = EventInputs.startedWith(), has = Number(started[containerMemoryName])
  if (!size || !has || memoryMib(size.memory) <= has) return Effect.void
  // Undone with too little memory is better than not undone. After a no, a host runs each undo by itself.
  if (runtime.sizes.undoing || started[undoVariable] === "1") return Effect.logWarning(`Step ${id} asks for ${size.memory} and undoes what failed in a Container with ${has / 1024} GiB`)
  return Effect.fail(new WorkflowPlanError(`Step ${id} asks for ${size.memory}, but its Container started with ${has / 1024} GiB: ci.ts only came to that size after a command, or by what one said. Put CI.container around the step the workflow asks for`))
}

/** Step `id` runs in a Container of this size at least: one runs it whoever asks for it. */
const sized = (runtime: RuntimeShape, id: string, size: ContainerSize | undefined): Effect.Effect<void, WorkflowPlanError> => Effect.suspend(() => {
  const { asked, started } = runtime.sizes, before = asked.get(id)
  if (!size || (before && memoryMib(before.memory) >= memoryMib(size.memory))) return Effect.void
  asked.set(id, size)
  // A plan told a host. Where none did, the first one that asks for the step decided.
  if (runtime.mode !== "execute" || !started.has(id)) return Effect.void
  return runtime.sizesContainers ? Effect.fail(new WorkflowPlanError(`The Container of step ${id} started without its ${size.memory}. Provide CI.container where the step is first asked for`)) : enough(runtime, id, size)
})

/**
 * The size of a step's Container on a host, provided as any layer: around a step or several.
 *
 *     test.pipe(Effect.provide(CI.container({ memory: "8 GiB" })))
 *
 * The innermost one counts. Steps that share a Container get the largest. Locally it does nothing.
 */
export const container = (size: ContainerSize): Layer.Layer<never> => {
  memoryMib(size.memory)
  // Built anew each time: inside a step's own code, it is that step's.
  const layer = Layer.fresh(Layer.effect(Container, Effect.gen(function* () {
    const runtime = yield* Effect.serviceOption(Runtime), inside = yield* Effect.serviceOption(CurrentStep)
    if (runtime._tag === "Some" && inside._tag === "Some" && inside.value !== "$workflow") yield* Effect.orDie(sized(runtime.value, inside.value, size))
    return size
  })))
  containerLayers.add(layer)
  return layer
}

const runStep = <A>(
  definition: StepDefinition,
  dependencies: ReadonlyArray<string> = [],
): Effect.Effect<A, unknown, Runtime | CurrentStep> => {
  const id = definition.id
  const effect: Effect.Effect<A, unknown, Runtime | CurrentStep> = Effect.gen(function* () {
    const boundary = yield* Effect.serviceOption(PolicyBody)
    if (boundary._tag === "Some" && boundary.value) {
      return yield* Effect.fail(new WorkflowPlanError(
        `Step ${id} is yielded inside another step's native checkpoint; give that step checkpoint "command" or the default`,
      ))
    }
    // A step that has to pass before this one failed. What a finalizer asks for now, the workflow never got to.
    if ((yield* Needed)?.over) return yield* Effect.interrupt
    const runtime = yield* Runtime, parent = yield* CurrentStep, gate = parent === "$workflow" ? yield* PlanGate : undefined
    // Asked for again by another evaluation of the same workflow, which makes a step in its body anew.
    if (gate && runtime.nodes.has(id)) return (yield* gated(gate, id, Cache.get(runtime.cache, id))) as A
    // Effect says so to what it runs again. The first time counts: later on, it was asked for by what came of another try.
    const again = parent === "$workflow" ? (yield* Effect.context<never>()).mapUnsafe.get(Schedule.CurrentMetadata.key) as Schedule.Metadata | undefined : undefined
    // Not a failure: that one would be tried again.
    if (again?.attempt === 0) return yield* Effect.die(runtime.repeated ??= new LimitAroundStep(`Step ${id} runs once, so Effect.retry or Effect.repeat around it can't run it again. Let the step try again: CI.step(${JSON.stringify(id)}, …, { retries: { limit: 2, delay: "1 second" } })`))
    registerDefinition(runtime, definition)
    const to = runtime.provided.to, given = (yield* StepServices).get(id)
    const services = isInstall(definition) ? new Map<string, unknown>() : given ?? servicesIn(yield* Effect.context<never>(), runtime.provided.before)
    to.set(id, [...to.get(id) ?? [], { parent, services }])
    if (!isInstall(definition)) yield* sized(runtime, id, yield* Container)
    if (runtime.mode === "plan") {
      // The step itself: whether the workflow gates it or lets it fail is the workflow's.
      if (!(yield* Instead)) {
        const steps = yield* StepsAsked, reached = yield* StepReached
        steps?.set(id, { step: effect, inline: madeInRun(definition), services: to.get(id)![0]!.services, provided: to.get(id)!.some((each) => each.services.size > 0), used: runtime.usedByWorkflow() })
        if (reached?.id === id && parent === "$workflow" && !gate && services.size && reached.ready()) yield* reached.over
      }
      const asks = runtime.asks.get(id) ?? new Map<string, Array<Ask>>()
      runtime.asks.set(id, asks.set(parent, [...asks.get(parent) ?? [], yield* Asking]))
    }
    if (parent === "$workflow" && runtime.guess.given.size) runtime.guess.unsure.add(id)
    yield* runtime.demand(parent, id, runtime.mode === "plan" ? yield* Asking : plainAsk)
    for (const dependency of dependencies) {
      yield* runtime.addDependency(id, dependency)
    }
    const replay = yield* ownReplay
    // Before it runs: one that fails, and that the step goes on without, counts too.
    const installs = definition === actionDefinitions.get(workspace as object)
    if (replay?.touched && !installs) replay.later.add(id)
    // The workflow needs it before this check (`--needs`): nothing here goes on without it.
    const needed = yield* Needed
    const service = (yield* ownService) ?? given?.keys().next().value
    if (service !== undefined && runtime.mode === "execute" && parent === "$workflow") givenSteps.add(id)
    const waits = yield* Waiting, alone = Cache.get(runtime.cache, id), result = (given ? withServices(alone, given, runtime.provided.before) : alone).pipe(Effect.provideService(Given, service))
    const ran = () => ["complete", "reused", "verified"].includes(runtime.nodes.get(id)?.status ?? "")
    const asked = inTurn(id, { done: ran, wrote: () => !onlyChecksOut(runtime, definition) && !ownInstalls.has(definition), command: definition.command === true, ...(definition.uses ? { uses: definition.uses() } : {}) }, waits ? waits.demand(parent, id, result) : result).pipe(Effect.provideService(Asking, plainAsk),
      needed?.ids.has(id) ? Effect.catchCause((cause) => (needed.over = true, needed.fail(), Deferred.failCause(needed.failed, cause).pipe(Effect.andThen(Effect.interruptible(Effect.never))))) : (self) => self)
    if (runtime.mode === "plan" && (yield* Fails) === id) return yield* Effect.fail(new Error(`${id} failed`))
    const instead = parent === "$workflow" ? yield* Instead : undefined, own = (yield* gate ? gated(gate, id, asked) : asked) as A
    const unlike = givenUnlike(id, to, runtime.provided.looked)
    if (unlike !== undefined) return yield* Effect.fail(new WorkflowPlanError(unlike))
    const value = instead?.id === id ? instead.value as A : own
    // An install does what these files say; what the step's commands read of it is recorded as ever.
    if (replay?.touched && value instanceof Workspace && installs)
      for (const file of ["package.json", ...Object.values(lockfileNames).flat()]) yield* readByCode(value, file, undefined)
    runtime.receive(parent, id, value)
    if (value instanceof Workspace) giveWorkspace(runtime, parent, value, onlyChecksOut(runtime, definition) ? undefined : id)
    else if (typeof value === "object" && value !== null || typeof value === "function") giveObject(runtime, parent)
    if (runtime.mode === "plan" && parent === "$workflow" && !(value instanceof Workspace) &&
      (value === undefined ? mayReturn(definition) && [...usedBy(runtime, id)].some((each) => runtime.guess.absent.has(each)) : runtime.nodes.get(id)?.kind !== "approval")) runtime.guess.given.add(id)
    if (runtime.mode === "plan" && parent === "$workflow" && !(value instanceof Workspace) && (value !== undefined || mayReturn(definition)) &&
      [...usedBy(runtime, id)].some((each) => runtime.guess.called.has(each))) runtime.guess.unsure.add(id)
    return value
    // One it goes on without gave it the failure.
  }).pipe(Effect.tapCause(cause => Effect.gen(function* () {
    // A crash too, which the step may go on from (`Effect.catchDefect`).
    const error = Cause.squash(cause)
    if (unlooked(error) || !(Cause.hasFails(cause) || Cause.hasDies(cause))) return
    const runtime = yield* Runtime, parent = yield* CurrentStep
    runtime.receive(parent, id, failureValue(error))
    // An optional one may fail by itself, not for what it needs.
    if (!(yield* Asking).optional || Cause.hasDies(cause) || runtime.nodes.get(id)?.status === "skipped") runtime.needed(parent)
  })))
  actionIds.set(effect as object, id)
  actionDefinitions.set(effect as object, definition)
  return effect
}

/** Plans again as if step `id` gave the workflow `value`. */
const Instead = Context.Reference<{ readonly id: string; readonly value: unknown } | undefined>("@effect-ci/Instead", { defaultValue: () => undefined })
/** Planned again as if this step failed. */
const Fails = Context.Reference<string | undefined>("@effect-ci/Fails", { defaultValue: () => undefined })
/** The texts and numbers workflow bodies hold: what a value may be compared with (`=== "release"`). */
const bodyTexts = new Set<unknown>()
const readTexts = (body: unknown): void => {
  if (typeof body === "function") for (const [, , text, number] of body.toString().matchAll(/(["'`])((?:\\.|(?!\1)[^\\])*)\1|\b(\d+(?:\.\d+)?)\b/g)) bodyTexts.add(number === undefined ? text : Number(number))
}
/** A generator without `return` gives nothing, whatever its steps read. */
const mayReturn = ({ source }: StepDefinition) => !source || !/^\s*function\s*\*/.test(source) || /\breturn\b/.test(source)
const setBy = ({ source }: { readonly source?: string } = {}): { readonly sets?: string } => {
  const sets = source === undefined ? undefined : setsOutside(source)
  return sets === undefined ? {} : { sets }
}
/** A step and every step it uses. */
const usedBy = (runtime: RuntimeShape, id: string, all = new Set([id])): ReadonlySet<string> => {
  for (const edge of runtime.edges) if (edge.startsWith(`${id}->`) && !all.has(edge.slice(id.length + 2))) usedBy(runtime, edge.slice(id.length + 2), all.add(edge.slice(id.length + 2)))
  return all
}

const failureValue = (error: unknown): unknown => error instanceof Error
  ? { failed: error.name, message: error.message, ...Object.fromEntries(Object.entries(error).filter(([key]) => key !== "cause")) } : { failed: error }

/** Ends a replayed step's body with the value its last pass returned. */
class StepReplayed {
  readonly value: unknown
  constructor(value: unknown) {
    this.value = value
  }
}

/** A value one step gave another, comparable with a later run's; undefined when it can't be compared or holds a secret. */
const valueDigest = (value: unknown): string | undefined => {
  const seen = new Set<object>()
  const plain = (item: unknown): unknown => {
    if (item === undefined) return ["undefined"]
    if (item === null || typeof item === "boolean" || (typeof item === "number" && Number.isFinite(item))) return item
    if (typeof item === "string") {
      if (scrubSecrets(item) !== item) throw new Error("secret")
      return item
    }
    // A replayed step gives its folder with links followed.
    if (item instanceof Workspace) return ["workspace", item.kind, item.id, item.kind === "local" ? relative(realpathSync(process.cwd()), realpathSync(item.cwd)) : item.cwd, item.revision]
    if (typeof item !== "object" || seen.has(item)) throw new Error("not comparable")
    // Anything these keys don't say: a symbol, a hidden property, a regex match's `input`.
    const names = Array.isArray(item) ? [...item.keys()].map(String) : Object.keys(item)
    if (Reflect.ownKeys(item).some(key => key !== (Array.isArray(item) ? "length" : undefined) && !names.includes(key as string))) throw new Error("not comparable")
    seen.add(item)
    const copy = Array.isArray(item) ? ["array", item.map(plain)]
      : [null, Object.prototype].includes(Object.getPrototypeOf(item)) ? ["object", Object.keys(item).sort().map(key => [plain(key), plain((item as Record<string, unknown>)[key])])]
      : undefined
    if (!copy) throw new Error("not comparable")
    seen.delete(item)
    return copy
  }
  try { return createHash("sha256").update(JSON.stringify(plain(value))).digest("hex") } catch { return undefined }
}

/** What a step returned, stored for replay; undefined when it can't be stored faithfully. */
const encodeStepValue = (root: string, value: unknown): StepReplay.StoredValue | undefined => {
  if (value === undefined) return { kind: "undefined" }
  if (value instanceof Workspace) {
    if (value.kind !== "local" || value.revision) return undefined
    const path = relative(root, realpathSync(value.cwd))
    return path.startsWith("..") || isAbsolute(path) ? undefined : { kind: "workspace", path }
  }
  try {
    const json: unknown = JSON.parse(JSON.stringify(value))
    // A value that holds a secret is never stored, so the step runs again.
    // Each string by itself too: JSON writes a newline or a quote in one otherwise.
    const text = JSON.stringify(value) ?? ""
    let secret = scrubSecrets(text) !== text
    JSON.stringify(value, (key, item: unknown) => {
      if (scrubSecrets(key) !== key || (typeof item === "string" && scrubSecrets(item) !== item)) secret = true
      return item
    })
    return isDeepStrictEqual(json, value) && !secret ? { kind: "json", json } : undefined
  } catch {
    return undefined
  }
}

/** What a `CI.always` step returned, for a host to compare with what an earlier run got (`Answer`). No answer never counts as the same one. */
const answerOf = (value: unknown, did: string | undefined): Answer => {
  if (did !== undefined) return { no: did }
  if (value === undefined || value === null || value === "") return { no: "gave no answer" }
  if (value instanceof Workspace || valueDigest(value) === undefined) return { no: "gave an answer that can't be compared" }
  const text = JSON.stringify(value)
  return text.length > 4096 ? { no: "gave an answer over 4 KB" } : isDeepStrictEqual(JSON.parse(text), value) ? { value } : { no: "gave an answer that can't be compared" }
}

const decodeStepValue = (root: string, value: StepReplay.StoredValue): unknown =>
  value.kind === "workspace" ? Workspace.local(join(root, value.path)) : value.kind === "json" ? value.json : undefined

const actionIds = new WeakMap<object, string>()

/** Lets the workflow pass when this step fails. Around `CI.env("NAME")`: the step also runs when nobody set NAME. */
export const optional = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A | undefined, E, R | Runtime> => {
  const name = envNames.get(effect as object)
  if (name !== undefined) return bindEnv(name, true) as unknown as Effect.Effect<undefined, E, R>
  const stepId = actionIds.get(stepOf(effect))
  if (!stepId) throw new Error("CI.optional expects a CI action, a step or CI.env(\"NAME\")")

  const optionalEffect = Effect.gen(function* () {
    const runtime = yield* Runtime
    yield* guessing(runtime).markOptional(stepId)
    if (yield* PlanGate) return yield* effect.pipe(Effect.provideService(Asking, { ...(yield* Asking), optional: true }),
      Effect.catchIf((error) => { const failed = unlooked(error); return failed instanceof CheckFailed && failed.check.own && failed.check.id === stepId }, () => Effect.undefined))
    return yield* effect.pipe(
      Effect.provideService(Asking, { ...(yield* Asking), optional: true }),
      Effect.catch((error) => runtime.recoverOptional(stepId).pipe(
        Effect.flatMap((recovered) => recovered
          ? Effect.undefined
          : Effect.fail(error)),
      )),
    )
  })
  actionIds.set(optionalEffect as object, stepId)
  const definition = actionDefinitions.get(stepOf(effect))
  if (definition) actionDefinitions.set(optionalEffect as object, definition)
  return optionalEffect
}

/**
 * Runs a step only when the event matches, and shows the condition in the plan:
 * `deploy.pipe(CI.when(CI.Condition.ref("refs/heads/main")))`.
 * Use ordinary Effect control flow for runtime-only decisions; use `when` when
 * operators and remote runners need to inspect the branch before execution.
 */
export const when: {
  (condition: Condition): <A, E, R>(self: Effect.Effect<A, E, R>) => Effect.Effect<A | undefined, E, R | Runtime | CurrentStep | WorkflowEvent>
  <A, E, R>(self: Effect.Effect<A, E, R>, condition: Condition): Effect.Effect<A | undefined, E, R | Runtime | CurrentStep | WorkflowEvent>
} = dual(2, <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  condition: Condition,
): Effect.Effect<A | undefined, E, R | Runtime | CurrentStep | WorkflowEvent> => {
  const stepId = actionIds.get(stepOf(effect))
  if (!stepId) throw new Error("CI.when expects a CI action or step, or what a step was piped through (step.pipe(…))")

  const conditional = Effect.gen(function* () {
    const runtime = yield* Runtime
    const definition = actionDefinitions.get(stepOf(effect)), parent = yield* CurrentStep
    // A plan runs the workflow's code again, which makes a step in its body anew.
    if (definition && !(parent === "$workflow" && runtime.nodes.has(stepId) && (yield* PlanGate))) registerDefinition(runtime, definition)

    if (runtime.mode === "plan") {
      // This event skips it, so an image only it runs in doesn't move the run there.
      const event = EventInputs.unwatched(yield* WorkflowEvent)
      const matches = matchesCondition(condition, event), outer = yield* Asking
      // As a run does: its checks are found by running the code.
      if (!matches && parent === "$workflow" && (yield* PlanGate)) return undefined
      return yield* (matches ? effect
        : effect.pipe(Effect.catchIf(error => error instanceof ImageRequiredError, () => Effect.undefined))
      ).pipe(Effect.provideService(Asking, { ...outer, conditions: [...outer.conditions, condition], live: outer.live && matches }))
    }

    const event = EventInputs.unwatched(yield* WorkflowEvent)
    for (const field of EventInputs.conditionFields(condition)) {
      // In a workflow it decides only which steps run; in a step, what that step does.
      runtime.readEvent(parent === "$workflow" ? "$conditions" : parent, field)
    }
    if (matchesCondition(condition, event)) return yield* effect

    yield* runtime.demand(parent, stepId)
    yield* runtime.skip(stepId, condition)
    return undefined
  })

  actionIds.set(conditional as object, stepId)
  const definition = actionDefinitions.get(stepOf(effect))
  if (definition) actionDefinitions.set(conditional as object, definition)
  return conditional
})

export interface AllOptions {
  /** How many actions run at once. Default: all of them. `1` runs them in order. */
  readonly concurrency?: number | "unbounded"
  /** Interrupt the others at the first failure. Default: every action finishes, and the run reports every failure. */
  readonly failFast?: boolean
}

type Goal<Action> = Effect.Effect<Action, any, any> | Workflow<Action>
type Effects = Iterable<Effect.Effect<any, any, any>> | Record<PropertyKey, Effect.Effect<any, any, any>>
/** What `CI.all` runs for `Arg`: a workflow's own effect, anything else as it is. */
type EffectsOf<Arg> = Arg extends ReadonlyArray<unknown> | Record<PropertyKey, Goal<any>>
  ? { readonly [K in keyof Arg]: Arg[K] extends Workflow<any> ? Arg[K]["effect"] : Arg[K] }
  : Arg extends Iterable<infer Each> ? Iterable<Each extends Workflow<any> ? Each["effect"] : Each> : never

/**
 * Runs actions in parallel, steps or whole workflows: siblings in the plan. Whatever the workflow yields
 * next runs after all of them. Every action finishes and the result fails with
 * every failure, unless `failFast` is set. The result has the input's shape.
 */
export const all = <const Arg extends Iterable<Goal<any>> | Record<PropertyKey, Goal<any>>>(
  actions: Arg,
  options: AllOptions = {},
): EffectsOf<Arg> extends infer Each extends Effects ? Effect.All.Return<Each, { readonly concurrency: "unbounded" }> : never => {
  const effects = Effect.sync(() => mapActions(actions, action => workflowDefinitions.has(action) ? (action as unknown as Workflow<unknown>).effect : action))
  // A bounded CI.all still forks every branch, so the plan shows siblings; a semaphore limits how many run.
  const limited = typeof options.concurrency === "number"
    ? Effect.zipWith(Semaphore.make(options.concurrency), effects, (semaphore, each) => mapActions(each, semaphore.withPermits(1)))
    : effects
  const run = Effect.flatMap(limited, (actions) => options.failFast
    ? Effect.all(actions as Iterable<Effect.Effect<unknown, unknown, unknown>>, { concurrency: "unbounded" })
    : settle(actions))
  const together = Effect.flatMap(Effect.serviceOption(Runtime), (found) => {
    const runtime = found._tag === "Some" ? found.value : undefined, ids = runtime?.mode !== "plan" ? []
      : Object.values(Symbol.iterator in Object(actions) ? [...actions as Iterable<object>] : actions).map((action) => actionIds.get(action as object))
    if (!runtime || !ids.length || ids.includes(undefined)) return run
    return Effect.gen(function* () {
      const parent = yield* CurrentStep
      return yield* (yield* runtime.opening(parent)) ? run.pipe(Effect.provideService(Together, { parent, ids: ids as ReadonlyArray<string> })) : run
    })
  })
  return together as never
}

const mapActions = <Arg>(actions: Arg, f: (effect: Effect.Effect<unknown, unknown, unknown>) => Effect.Effect<unknown, unknown, unknown>): Arg =>
  (Symbol.iterator in Object(actions)
    ? [...actions as Iterable<Effect.Effect<unknown, unknown, unknown>>].map(f)
    : Object.fromEntries(Object.entries(actions as Record<string, Effect.Effect<unknown, unknown, unknown>>).map(([key, effect]) => [key, f(effect)]))) as Arg

const settle = (actions: unknown) => {
  const settled = Effect.all(actions as Iterable<Effect.Effect<unknown, unknown, unknown>>, { concurrency: "unbounded", mode: "result" }) as
    Effect.Effect<ReadonlyArray<Result.Result<unknown, unknown>> | Record<string, Result.Result<unknown, unknown>>, never, unknown>
  return settled.pipe(Effect.flatMap((results) => {
    const values = Object.values(results)
    const errors = values.filter(Result.isFailure).map((result) => result.failure)
    if (errors.length > 0) return Effect.fail(failedTogether(errors))
    const unwrap = (result: Result.Result<unknown, unknown>) => (result as Result.Success<unknown, unknown>).success
    return Effect.succeed(Array.isArray(results)
      ? results.map(unwrap)
      : Object.fromEntries(Object.entries(results).map(([key, result]) => [key, unwrap(result)])))
  }))
}

/** A failure shared by several branches (a memoized prerequisite) is one failure. */
const failedTogether = <E>(errors: ReadonlyArray<E>): E | AggregateError => {
  const distinct = [...new Set(errors)]
  return distinct.length === 1 ? distinct[0]! : failedAsOne(distinct, (errors) => new AggregateError(errors, [
    `${errors.length} steps failed:`,
    ...errors.map((error) => `  ${error instanceof Error ? error.message : String(error)}`),
  ].join("\n")))
}

/** Turborepo ended before this task did. */
class TaskStopped extends Error {
  readonly _tag = "TaskStopped"
  constructor(id: string) { super(`Turborepo stopped before ${id} was done`) }
}

/** A step in a concurrency group, from `CI.runs`. */
export interface GroupRun {
  readonly id: string
  readonly status: "running" | "waiting"
  /** The event ref of the run that owns the step. */
  readonly ref?: string
  readonly sha?: string
  /** Interrupts a running step (it still cleans up) or removes a waiting one. Either fails with `CI.StepCanceled`. */
  readonly cancel: Effect.Effect<void, unknown>
}

/**
 * The steps in a concurrency group right now: the running one first, then the
 * waiting ones in arrival order. Planning returns `[]`. Reading and deciding
 * are not atomic: two runs that arrive together can both see an empty group,
 * though their grouped steps still run one at a time.
 */
export const runs = (group: StepConcurrency): Effect.Effect<ReadonlyArray<GroupRun>, unknown, Runtime | WorkflowEvent> =>
  Effect.gen(function* () {
    const runtime = guessing(yield* Runtime)
    if (runtime.mode === "plan") return []
    const { coordinator } = runtime
    if (!coordinator) return yield* Effect.fail(new WorkflowPlanError("CI.runs needs a shared concurrency coordinator"))
    const name = groupName(group, EventInputs.unwatched(yield* WorkflowEvent))
    return (yield* coordinator.runs(name)).map((run): GroupRun => ({
      ...run,
      cancel: Effect.asVoid(coordinator.update(name, { id: run.id, operation: "cancel" })),
    }))
  })

/**
 * A step with `concurrency` runs one at a time with every other step in its
 * group, first come first served, across runs that share a coordinator.
 */
export const step = <A>(
  id: string,
  body: StepBody<A>,
  options: StepOptions & { readonly concurrency?: StepConcurrency } = {},
): Effect.Effect<A, unknown, Runtime | CurrentStep> => {
  const { concurrency, ...policy } = options
  validateStepOptions(id, policy)
  const effect = runStep<A>({ id, body: bodyToEffect(body), options: policy, ...(concurrency ? { concurrency } : {}),
    ...(typeof body === "function" ? { source: body.toString() } : { opaque: true as const }), ...(runningWorkflows > 0 ? { inline: true as const } : {}) })
  stepsMade.set(id, (stepsMade.get(id) ?? 0) + 1)
  if (!runningWorkflows) loadedSteps.set(id, loadedSteps.has(id) ? undefined : effect)
  stepDefinitions.set(effect, { id: id, definition: actionDefinitions.get(effect as object)! })
  return pipes(effect)
}

/**
 * Gives a step a step that reverses it: `CI.step("deploy", …).pipe(CI.rollback(undo))`.
 * The undo step runs once if the step fails after its retries, or a later step fails.
 */
export const rollback: {
  (undo: Effect.Effect<unknown, unknown, any>): <A>(self: Effect.Effect<A, unknown, Runtime | CurrentStep>) => Effect.Effect<A, unknown, Runtime | CurrentStep>
  <A>(self: Effect.Effect<A, unknown, Runtime | CurrentStep>, undo: Effect.Effect<unknown, unknown, any>): Effect.Effect<A, unknown, Runtime | CurrentStep>
} = dual(2, <A>(self: Effect.Effect<A, unknown, Runtime | CurrentStep>, undo: Effect.Effect<unknown, unknown, any>): Effect.Effect<A, unknown, Runtime | CurrentStep> => {
  const piped = stepOf(self), definition = actionDefinitions.get(piped)
  if (!definition || !stepDefinitions.has(piped)) throw new Error("CI.rollback expects a CI step, or what a step was piped through (step.pipe(…))")
  const undoId = actionIds.get(undo as object)
  if (!undoId) throw new Error(`Rollback for ${definition.id} must be a CI step`)
  const effect = runStep<A>({ ...definition, rollback: { id: undoId, effect: undo } })
  loadedSteps.set(definition.id, undefined)
  stepDefinitions.set(effect, { id: definition.id, definition: actionDefinitions.get(effect as object)! })
  return again(self, pipes(effect))
})

/**
 * Runs a step every time: `CI.step("smoke test production", …).pipe(CI.always)`. Every other
 * step is cached, signed and reused when its traced inputs are unchanged, outputs included.
 * An always step gets no receipt, no Vite+ cache hit and no step replay.
 */
export const always = <A>(self: Effect.Effect<A, unknown, Runtime | CurrentStep>): Effect.Effect<A, unknown, Runtime | CurrentStep> => {
  const piped = stepOf(self), definition = actionDefinitions.get(piped)
  if (!definition || !stepDefinitions.has(piped)) throw new Error("CI.always expects a CI step, or what a step was piped through (step.pipe(…))")
  const effect = runStep<A>({ ...definition, always: true })
  loadedSteps.set(definition.id, undefined)
  stepDefinitions.set(effect, { id: definition.id, definition: actionDefinitions.get(effect as object)! })
  return again(self, pipes(effect))
}

export const workflow = <A>(
  id: string,
  body: WorkflowBody<A>,
): Workflow<A> => {
  readTexts(body)
  const effect: Workflow<A>["effect"] = Effect.isEffect(body)
    ? bodyToEffect(body as StepBody<A>)
    : Effect.flatMap(WorkflowEvent, event => bodyToEffect<A>(() => body({ event })))
  return defineWorkflow(id, effect, [])
}

/** What a `CI.on` handler does: a step or any effect, a workflow, or a function of the event. */
export type EventHandler<Tag extends EventTag> =
  | Effect.Effect<any, any, any>
  | Workflow<any>
  | ((event: Extract<Event, { readonly _tag: Tag }>) =>
    | void
    | Generator<any, any, any>
    | Effect.Effect<any, any, any>
    | Workflow<any>
    | Promise<unknown>)

/** One handler per event tag: each gets its own event, narrowed by `_tag`. */
export type EventHandlers = {
  readonly [K in EventTag]?: EventHandler<K>
}

/**
 * Routes each event to its handler. Several events can share one, as with `Effect.catchTag`:
 * `export default CI.on(["Push", "MergeQueue"], checks)`. Or give each its own, as with `Effect.catchTags`:
 * `export default CI.on({ Push: checks, FlagChanged: ({ flag }) => announce(flag) })`.
 * An event with no handler runs nothing. On a host it starts no run at all, so
 * push-only work (checkout, install, checks) never runs for an alert or a flag.
 * It has no name: the CLI names a default export after the project, and a named
 * export after its export name (`export const nightly = CI.on({ Schedule })` is "nightly").
 */
export const on: {
  <const Tags extends readonly [EventTag, ...ReadonlyArray<EventTag>]>(tags: Tags, handler: EventHandler<Tags[number]>): Workflow<void>
  (handlers: EventHandlers): Workflow<void>
} = (first: ReadonlyArray<EventTag> | EventHandlers, shared?: EventHandler<any>): Workflow<void> => {
  const handlers: EventHandlers = Array.isArray(first) ? Object.fromEntries(first.map(tag => [tag, shared])) : first as EventHandlers
  const effect: Workflow<void>["effect"] = Effect.flatMap(WorkflowEvent, (event) => {
    const { _tag: tag } = EventInputs.unwatched(event)
    const handler = handlers[tag] as EventHandler<any> | undefined
    // Which handler runs, not what its steps do: what a host runs of this workflow depends on it, unless all events share one.
    if (Object.values(handlers).some(each => each !== handler)) EventInputs.reportField("_tag")
    if (!handler) return Effect.void
    // A handler may be or return another workflow (`Push: checks`): run it, as `yield*` would.
    return Effect.asVoid(bodyToEffect(() => {
      const result = typeof handler === "function" ? handler(event as never) : handler
      return workflowDefinitions.has(result as never) ? (result as Workflow<unknown>).effect : result as never
    }))
  })
  for (const handler of Object.values(handlers)) readTexts(handler)
  const definition = defineWorkflow("ci", effect, []) as Workflow<void>
  workflowRoutes.set(definition, Object.keys(handlers).filter(tag => handlers[tag as EventTag]) as Array<EventTag>)
  return definition
}

const defineWorkflow = <A>(
  id: string,
  effect: Workflow<A>["effect"],
  notifiers: ReadonlyArray<NotifierLayer>,
): Workflow<A> => {
  const definition: Workflow<A> = {
    id,
    effect,
    [Symbol.iterator]: () => effect[Symbol.iterator](),
    pipe() {
      return pipeArguments(this, arguments)
    },
  }
  workflowDefinitions.add(definition)
  workflowNotifiers.set(definition, notifiers)
  return definition
}

/**
 * Gives a workflow notifiers: `CI.workflow(...).pipe(CI.provide(Slack.layer({ channel: "#deploys" })))`.
 * Each notifier gets every event of a run. A notifier never fails the run.
 * And how a host's branches move: `CI.on(…).pipe(CI.provide(CI.mergeQueue(), CI.protect({ branches: ["staging"] })))`.
 */
export const provide = (...layers: ReadonlyArray<NotifierLayer | SettingLayer>) =>
  <A>(self: Workflow<A>): Workflow<A> => {
    if (layers.some((layer) => containerLayers.has(layer))) throw new Error("CI.provide gives a workflow its notifiers. A Container's size goes around steps: CI.all([test, build]).pipe(Effect.provide(CI.container({ memory: \"8 GiB\" })))")
    const provided = defineWorkflow(self.id, self.effect, [...notifiersOf(self), ...layers.filter((layer): layer is NotifierLayer => !isSetting(layer))])
    giveSettings(provided, [...settingsOf(self), ...layers.filter(isSetting)])
    const handled = workflowRoutes.get(self)
    if (queuesOf(provided).length && handled && !handled.includes("MergeQueue"))
      throw new Error("CI.mergeQueue: this workflow has no MergeQueue handler, so nothing would be checked in the queue. Say which checks a commit passes before it lands: CI.on({ …, MergeQueue: checks })")
    // A `CI.on` workflow keeps its handled events.
    const routes = workflowRoutes.get(self)
    if (routes) workflowRoutes.set(provided, routes)
    return provided
  }

// What a host tells the CLI running its check (apps/effect-ci standalone-program.ts, standalone-worker.ts):
// which image the run is in, that it is a host workspace. A command the check runs is
// not on the host: a nested `effect-ci run` in it (a test, a package script) runs as it
// would on any machine, and must not demand the host's image or its check cache.
const hostControl = ["EFFECT_CI_IMAGE", "EFFECT_CI_HOST_WORKSPACE", "EFFECT_CI_HOST_CHECK", "EFFECT_CI_UNTRACED_CHECK", "EFFECT_CI_ALWAYS_CHECK", "EFFECT_CI_HOSTED_APPROVALS",
  "EFFECT_CI_INSTALL_TRACE", "EFFECT_CI_DEPENDENCY_KEY", "EFFECT_CI_DEPENDENCY_REASON", "EFFECT_CI_LOOK"] as const

const inheritedEnvironment = (): NodeJS.ProcessEnv => {
  if (onHost()) return stepEnvironment(process.env)
  const { EFFECT_CI_EVENT_FD: _eventPipe, EFFECT_CI_ENV: _allowed, ...inherited } = process.env
  for (const name of markedSecrets.names) delete inherited[name]
  for (const name of hostControl) delete inherited[name]
  for (const name of EventInputs.eventVariables) delete inherited[name]
  // As on any CI, on a laptop too: test runners, package managers and projects' own configs ask for it.
  return { ...inherited, CI: "true" }
}

const makeLocalCommandExecutor = (output: "inherit" | "silent" = "inherit"): CommandExecutor => ({
  supportsEnv: true,
  execute: ({ bindings, command, declared, onHeard, onOutput, onStart, stepId, workspace }) => Effect.callback<CommandExecutionResult, CommandError>((resume) => {
    const stdout: Array<string> = []
    const stderr: Array<string> = []
    const installed = hostInstalled()
    if (installed) rmSync(installed, { force: true })
    // This descriptor belongs to the current runtime/reporter process pair.
    // Business commands have only stdin/stdout/stderr, not that event pipe.
    // Nested SDK/CLI processes must not write into a stale descriptor or
    // impersonate this workflow's events. The parent's emitter stays required.
    // Only explicit bindings can restore a marked name.
    const commandEnvironment = { ...inheritedEnvironment(), ...declared }
    for (const [name, value] of bindings ?? []) commandEnvironment[name] = Redacted.value(value)
    // Vite+ keys a task's cache by a plain hash of each variable the task declares, and sends it to the
    // remote cache: a command given a secret never uses that cache.
    if (bindings?.size) commandEnvironment.VP_REMOTE_CACHE = "off"
    const colorDepth = output === "inherit"
      && process.env.FORCE_COLOR === undefined
      && process.env.NO_COLOR === undefined
      && process.env.NODE_DISABLE_COLORS === undefined
      ? Math.max(
          process.stdout.isTTY ? process.stdout.getColorDepth() : 1,
          process.stderr.isTTY ? process.stderr.getColorDepth() : 1,
        )
      : 1
    const child = spawn(command, {
      cwd: workspace.cwd,
      env: colorDepth > 1
        ? { ...commandEnvironment, FORCE_COLOR: colorDepth >= 24 ? "3" : colorDepth >= 8 ? "2" : "1" }
        : commandEnvironment,
      shell: true,
      stdio: ["inherit", "pipe", "pipe"],
    })
    if (child.pid !== undefined) onStart?.(child.pid)

    const forward = (stream: "stdout" | "stderr", chunk: string) => {
      onHeard?.()
      const text = bindings ? chunk : scrubSecrets(chunk)
      if (stream === "stdout") {
        stdout.push(text)
      } else {
        stderr.push(text)
      }
      if (!bindings) onOutput(stream, text)
    }

    child.stdout?.setEncoding("utf8").on("data", (chunk: string) => forward("stdout", chunk))
    child.stderr?.setEncoding("utf8").on("data", (chunk: string) => forward("stderr", chunk))

    child.once("error", () => resume(Effect.fail(new CommandError(stepId, command, workspace.cwd, 1))))
    child.once("close", (status, signal) => {
      // As a shell says it: 137 is what a command killed for want of memory ends with.
      const code = status ?? (signal === "SIGKILL" ? 137 : signal === "SIGTERM" ? 143 : null)
      // Buffer bound streams until exit: a write boundary may split a credential.
      const redact = redactBound(bindings)
      const stdoutText = redact(stdout.join(""))
      let stderrText = redact(stderr.join(""))
      if (bindings && stdoutText) onOutput("stdout", stdoutText)
      if (bindings && stderrText) onOutput("stderr", stderrText)
      if (code !== 0) {
        // It may have failed for want of one: only when the command or its output names it.
        // A failure that names none (a syntax error, a failed test) has another cause.
        const names = EventInputs.hiddenNamed(`${command}\n${stdoutText}\n${stderrText}`)
          .filter(name => !(name in (declared ?? {})) && !bindings?.has(name))
        if (names.length) {
          const note = `effect-ci: ${names.join(", ")} ${names.length > 1 ? "are" : "is"} hidden from this step. Add yield* CI.env("${names.includes("GITHUB_REF") ? "GITHUB_REF" : names[0]}") if it needs ${names.length > 1 ? "one" : "it"}.\n`
          onOutput("stderr", note)
          stderrText += note
        }
      }
      // Agent failures need diagnostics from this attempt, not a second execution.
      // Keep only the tail of each stream in the error envelope (32K characters).
      const limit = 32 * 1024
      resume(code === 0
        ? Effect.succeed({ exitCode: 0, stderr: stderrText, stdout: stdoutText })
        : Effect.fail(new CommandError(stepId, command, workspace.cwd, code ?? 1, undefined, {
            stdout: stdoutText.slice(-limit), stderr: stderrText.slice(-limit),
            truncated: stdoutText.length > limit || stderrText.length > limit,
          })))
    })

    // Interrupted (a cancelled or superseded check): stop the command and everything it started.
    return Effect.callback<void>(done => {
      if (child.exitCode !== null || child.signalCode !== null) {
        done(Effect.void)
      } else {
        child.once("close", () => done(Effect.void))
        killTree(child.pid)
      }
    })
  }),
})

/** SIGTERM to a process and its descendants, children first, so none outlives a cancelled command. */
const killTree = (pid: number | undefined) => {
  if (pid === undefined) return
  const children = new Map<number, Array<number>>()
  try {
    for (const line of execFileSync("ps", ["-A", "-o", "pid=,ppid="], { encoding: "utf8" }).split("\n")) {
      const [child, parent] = line.trim().split(/\s+/).map(Number)
      if (child && parent) children.set(parent, [...children.get(parent) ?? [], child])
    }
  } catch { /* no ps: only the command itself */ }
  const order: Array<number> = []
  const visit = (id: number) => { for (const child of children.get(id) ?? []) visit(child); order.push(id) }
  visit(pid)
  for (const id of order) try { process.kill(id, "SIGTERM") } catch { /* already gone */ }
}

/** A one-phase CI.step with no explicit checkpoint: the runtime owns its retries, around the whole body. */
const bodyPolicy = (definition: StepDefinition): boolean => definition.options.checkpoint === undefined

const withStepPolicy = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  options: WorkflowStepConfig,
): Effect.Effect<A, any, R> => {
  let attempt = 0
  const effectBody = effect
  effect = Effect.suspend(() => effectBody.pipe(Effect.provideService(Attempt, ++attempt))) as Effect.Effect<A, E, R>
  const timed = options.timeout === undefined
    ? effect
    : effect.pipe(Effect.timeout(options.timeout))
  const retries = options.retries

  if (!retries || retries.limit <= 0) return timed

  const schedule: Schedule.Schedule<any, any> = retries.backoff === "exponential"
    ? Schedule.exponential(retries.delay)
    : retries.backoff === "linear"
    ? Schedule.addDelay(
        Schedule.forever,
        ({ output: attempt }) => Effect.succeed(Duration.times(
          Duration.fromInputUnsafe(retries.delay),
          attempt + 1,
        )),
      )
    : Schedule.spaced(retries.delay)

  // Each failed attempt that will run again says so, so a retry is visible without -v.
  const announced = timed.pipe(Effect.tapError(() => attempt <= retries.limit
    ? Effect.logWarning(`↻ attempt ${attempt} of ${retries.limit + 1} failed, retrying`)
    : Effect.void))
  return announced.pipe(Effect.retry({ times: retries.limit, schedule }))
}

const makeRuntime = (
  workflowId: string,
  ci: boolean,
  mode: WorkflowPlan["mode"],
  output: "inherit" | "silent",
  emitEvent: (event: RuntimeEvent) => Effect.Effect<void>,
  event: Event,
  approvalHandler: ApprovalHandler | undefined,
  commandExecutor: CommandExecutor = makeLocalCommandExecutor(output),
  workspaceFileSystem: WorkspaceFileSystem = localWorkspaceFileSystem,
  workspacePersistence: WorkspacePersistence,
  checkCache?: CheckCache,
  rerun?: {
    readonly previous: WorkflowAttempt
    readonly selection: WorkflowRerunPlan
  },
  actionExecutor?: ActionExecutor,
  stepResultCache?: StepResultCache,
  workspaceChanges?: WorkspaceChangeProvider,
  force = false,
  coordinator?: StepCoordinator,
  allowsEnv = false,
  render?: StepRenderer,
) =>
  Effect.gen(function* () {
    const profile = yield* MachineProfile, profiles = new Map<string, Promise<string>>()
    let machine: string | undefined
    /** Before a command runs: what it runs on, where that isn't said yet. Another folder may have another Node.js. */
    const sayMachine = (cwd: string) => profile === undefined || mode === "plan" ? Effect.void : Effect.promise(async () => {
      const began = Date.now(), asked = profiles.get(cwd) ?? profile(cwd)
      profiles.set(cwd, asked)
      const found = await asked.catch(() => undefined)
      if (found === undefined || found === machine) return
      machine = found
      recordCall(`${machineCall}${found}`, began)
      render?.machine(found)
    })
    const definitions = new Map<string, StepDefinition>()
    const bufferedEvents = new Map<string, Array<RuntimeEvent>>()
    const emitOutsideBody = emitEvent
    emitEvent = (event) => {
      const buffer = "stepId" in event ? bufferedEvents.get(event.stepId) : undefined
      return buffer ? Effect.sync(() => { buffer.push(event) }) : emitOutsideBody(event)
    }
    const nodes = new Map<string, RuntimeNode>()
    const afterEdges = new Set<string>()
    const edges = new Set<string>()
    const failureOrigins = new Map<unknown, string>()
    /** Steps that asked for one that failed and has to pass. */
    const unmet = new Set<string>()
    const optionalSteps = new Set<string>()
    const usedFields = new Map<string, Set<string>>()
    /** What a step used of the event: itself, through what it depends on, or from the workflow around it. */
    const eventFields = (stepId: string): ReadonlySet<string> => {
      const fields = new Set<string>(usedFields.get("$workflow")), seen = new Set<string>()
      const visit = (id: string) => {
        if (seen.has(id)) return
        seen.add(id)
        for (const field of usedFields.get(id) ?? []) fields.add(field)
        // Made while another step ran: it may hold what that step used.
        if (definitions.get(id)?.inline) for (const holder of demanders.get(id) ?? []) for (const field of usedFields.get(holder) ?? []) fields.add(field)
        // Which one of its id runs, or what it holds, may be the event's choice.
        if (definitions.get(id)?.inline || stepsMade.get(id)! > 1) for (const field of ["_tag", ...usedFields.get("$conditions") ?? []]) fields.add(field)
        for (const edge of edges) if (edge.startsWith(`${id}->`)) visit(edge.slice(id.length + 2))
      }
      visit(stepId)
      return fields
    }
    /** What each step, and the workflow, got from other steps so far. */
    const received = new Map<string, Map<string, unknown>>()
    const guessesBefore = planGuesses.count
    const guess = { absent: new Set<string>(), given: new Set<string>(), unsure: new Set<string>(), called: new Set<string>() }
    const demanders = new Map<string, Set<string>>()
    /** What a step may hold of that: its own, and for one made while others ran, theirs. */
    const givenValues = (stepId: string): Record<string, unknown> => {
      const given: Record<string, unknown> = {}, seen = new Set<string>()
      const visit = (id: string) => {
        if (seen.has(id)) return
        seen.add(id)
        for (const [from, value] of received.get(id) ?? []) given[from] = value
        if (definitions.get(id)?.inline) for (const holder of demanders.get(id) ?? []) visit(holder)
      }
      visit(stepId)
      return given
    }
    const givenTo = (stepId: string): Record<string, string | undefined> =>
      Object.fromEntries(Object.entries(givenValues(stepId)).map(([from, value]) => [from, valueDigest(value)]))
    /** Each finished step's traced commands; absent when they don't tell all it did. */
    const work = new Map<string, ReadonlyArray<StepReplay.StepCommand & { readonly at: number }>>()
    /** What each finished step read; absent when that isn't all known. */
    const stepReads = new Map<string, ReadonlyArray<StepReplay.StepReads>>()
    /** The approvals that let this run go on. */
    const approvals: Array<ApprovalReplayInput & { readonly node: string; readonly did: Effect.Success<typeof ApprovalReplay>["did"] }> = []
    let writes = Trace.secretWrites()
    /** What the run did after `approval`: the step that asked and those that wait for it, with what they use. */
    const workAfter = (approval: (typeof approvals)[number]): StepReplay.ApprovedWork => {
      const before = new Set(approval.upstream.map(({ id }) => id)), after = new Set([approval.node]), all = [...edges, ...afterEdges].map(edge => edge.split("->") as [string, string])
      for (let count = 0; count !== after.size;) { count = after.size; for (const [from, to] of all) if (after.has(to)) after.add(from) }
      for (let count = 0; count !== after.size;) { count = after.size; for (const [from, to] of all) if (after.has(from) && !before.has(to)) after.add(to) }
      // Not another approval, or a step the event leaves out.
      const steps = [...after].filter(id => { const node = nodes.get(id); return node?.kind !== "approval" && !(node?.status === "skipped" && node.condition) })
      const code = workflowCode.commands.filter(({ root, record }) => Object.keys(record!.files).every(file => Trace.mayHoldSecret(writes, root, file) === undefined))
      return {
        event: EventInputs.recordEvent(event, new Set([...usedFields.get("$workflow") ?? [], ...usedFields.get("$conditions") ?? [], ...steps.flatMap(id => [...eventFields(id)])])),
        reads: [...code.map(({ record }) => record!), ...steps.flatMap(id => stepReads.get(id) ?? [])].map(({ files, dirs, outputs, replaced, folders = [] }) => ({ files, dirs, outputs, replaced, folders })),
        // The workflow's own code may choose by a file or an answer of Git's.
        known: workflowCode.why === undefined && code.length === workflowCode.commands.length && [...received.get("$workflow")?.keys() ?? []].every(from => definitions.has(from)) && steps.every(id => stepReads.has(id)),
      }
    }
    /** What the steps `later` ran, without those the step had before; or the one that doesn't say. */
    const laterWork = (stepId: string, later: ReadonlySet<string>): ReadonlyArray<StepReplay.StepCommand & { readonly at: number }> | string => {
      const below = (from: Iterable<string>, without: ReadonlySet<string>) => {
        const all = new Set<string>()
        const visit = (id: string) => {
          if (all.has(id) || without.has(id)) return
          all.add(id)
          for (const edge of edges) if (edge.startsWith(`${id}->`)) visit(edge.slice(id.length + 2))
        }
        for (const id of from) visit(id)
        return all
      }
      const before = below([...received.get(stepId)?.keys() ?? []].filter(id => !later.has(id)), new Set())
      const ids = [...below(later, before)]
      const unknown = ids.find(id => !work.has(id))
      return unknown ?? ids.flatMap(id => work.get(id)!)
    }
    const outputs = new Map<string, unknown>()
    const order = makeDemandOrder()
    /** By what asked: what a use the event skips would have started after. It counts only when no use holds. */
    const skippedOrder = new Map<string, Map<string, ReadonlyArray<string>>>()
    const liveSkipped = new Set<string>()
    const bodies = new Map<string, ReadonlyArray<Demand>>()
    const completedRollbacks: Array<{
      readonly primaryId: string
      readonly rollbackId: string
      readonly effect: Effect.Effect<unknown, unknown, any>
    }> = []
    const reusable = new Set(rerun?.selection.reuse ?? [])
    const previousNodes = new Map(
      rerun?.previous.plan.nodes.map((node) => [node.id, node]) ?? [],
    )
    let runtime!: RuntimeShape

    for (const id of reusable) {
      const previousNode = previousNodes.get(id)
      if (!previousNode) {
        return yield* Effect.fail(new WorkflowPlanError(
          `Previous attempt has no plan node for reusable step: ${id}`,
        ))
      }
      if (!Object.hasOwn(rerun?.previous.outputs ?? {}, id)) {
        return yield* Effect.fail(new WorkflowPlanError(
          `Previous attempt has no output for reusable step: ${id}`,
        ))
      }

      for (const dependency of previousNode.dependencies) edges.add(`${id}->${dependency}`)
      for (const dependency of previousNode.after) afterEdges.add(`${id}->${dependency}`)
      if (previousNode.optional) optionalSteps.add(id)
      nodes.set(id, {
        id,
        artifacts: [...(previousNode.artifacts ?? [])],
        commands: [...previousNode.commands],
        approvals: [...(previousNode.approvals ?? [])],
        ...(previousNode.kind ? { kind: previousNode.kind } : {}),
        ...(previousNode.condition ? { condition: previousNode.condition } : {}),
        ...(previousNode.rollbackFor
          ? { rollbackFor: previousNode.rollbackFor }
          : {}),
        secrets: new Set(previousNode.secrets ?? []),
        executedCommands: 0,
        verifiedCommands: 0,
        otherCommands: 0,
        status: "reused",
      })
      outputs.set(id, rerun!.previous.outputs[id])
      yield* emitEvent({
        type: "step.status",
        workflowId,
        stepId: id,
        status: "reused",
        optional: previousNode.optional,
        timestamp: new Date().toISOString(),
      })
    }

    /** What the host brought instead of a step it starts with (kept-build.ts), and what is true of the process before that. */
    const brings = mode === "execute" && !rerun ? yield* Brought : undefined
    let returned: ReadonlyMap<string, unknown> | undefined
    const useBrought = (id: string) => Effect.gen(function* () {
      if (!brings || (id !== brings.id && !returned?.has(id))) return undefined
      const say = (text: string) => Effect.sync(() => { if (render) render.output(id, "stdout", text); else if (output === "inherit") process.stdout.write(text) }).pipe(
        Effect.andThen(emitEvent({ type: "step.output", workflowId, stepId: id, stream: "stdout", text, timestamp: new Date().toISOString() })))
      if (id === brings.id) {
        const files = (yield* FolderTurns)?.run.files
        // What this step did first, the step's own run on the branch didn't have.
        const service = yield* Given
        // Its code holds the code of the steps it uses. A local run asks the same before it reuses a step.
        const source = definitions.get(id)?.source, changes = !brings.open ? undefined : source === undefined ? "its body is an Effect, which can't be told from another; write it as function* () { … }" : (yield* ChangedVariable)(source)
        const touched = !brings.open ? undefined : service !== undefined ? `it is given its own ${service}` : changes ?? (!files ? "the checkout can't be looked at" : !brings.sameVariables?.() ? "a variable was set before it"
          : yield* Effect.promise(() => files.touched().then((file) => file && `${file} was changed before it`, () => "the checkout can't be looked at")))
        yield* say(`${touched ? `ran, ${touched}` : brings.said}\n`)
        if (!brings.open || touched) return undefined
        // Half of it there is no build: it fails then.
        returned = yield* Effect.sync(brings.open)
        // Without an answer here, the next command asks again, and fails without one.
        yield* Effect.promise(() => files!.wrote(id).catch(() => {}))
      }
      const node = nodes.get(id)
      nodes.set(id, { id, artifacts: [], commands: [], approvals: [], secrets: new Set(), executedCommands: 0, verifiedCommands: 0, otherCommands: 0, ...node, status: "reused" })
      outputs.set(id, returned!.get(id))
      yield* emitEvent({ type: "step.status", workflowId, stepId: id, status: "reused", optional: optionalSteps.has(id), timestamp: new Date().toISOString() })
      return { value: returned!.get(id) }
    })
    const cache = yield* Cache.make<string, unknown, unknown, Runtime, "lookup">({
      capacity: 1_000,
      timeToLive: Duration.infinity,
      requireServicesAt: "lookup",
      lookup: (id) => Effect.flatMap(useBrought(id), (found) => found ? Effect.succeed(found.value) : runs(id)),
    })
    const runs = (id: string): Effect.Effect<unknown, unknown, Runtime> => {
        const definition = definitions.get(id)
        if (!definition) return Effect.fail(new WorkflowOperationError(`Unknown CI step: ${id}`))

        const node: RuntimeNode = nodes.get(id) ?? {
          id,
          artifacts: [],
          commands: [],
          approvals: [],
          secrets: new Set(),
          executedCommands: 0,
          verifiedCommands: 0,
          otherCommands: 0,
          status: "planned" as const,
        }
        nodes.set(id, node)

        if (reusable.has(id)) {
          const reused = Effect.succeed(outputs.get(id))
          if (!definition.rollback || mode !== "execute") return reused

          return runtime.registerRollback(
            id,
            definition.rollback.id,
            definition.rollback.effect,
          ).pipe(
            Effect.tap(() => Effect.sync(() => {
              completedRollbacks.push({
                primaryId: id,
                rollbackId: definition.rollback!.id,
                effect: definition.rollback!.effect,
              })
            })),
            Effect.andThen(reused),
          )
        }

        node.status = mode === "plan" ? "planned" : "queued"
        const queued = emitEvent({
          type: "step.status",
          workflowId,
          stepId: id,
          status: node.status,
          optional: optionalSteps.has(id),
          timestamp: new Date().toISOString(),
        })

        // Whole-step replay (see step-replay.ts): set when this attempt replayed the step's last pass.
        let replayed = false
        const replayOutput = (stream: "stdout" | "stderr", text: string) => text
          ? Effect.sync(() => {
            if (render) render.output(id, stream, text)
            else if (output === "inherit") (stream === "stdout" ? process.stdout : process.stderr).write(text)
          }).pipe(Effect.andThen(emitEvent({ type: "step.output", workflowId, stepId: id, stream, text, timestamp: new Date().toISOString() })))
          : Effect.void
        const attemptReplay = Effect.gen(function* () {
          const directory = (yield* StepCacheRoot)(), secretWrites = writes = yield* SecretWrites
          const workflowFile = (yield* WorkflowModule)()
          if (mode === "execute" && definition.always) recordWhy(id, { reason: "always" })
          if (mode !== "execute" || definition.always || !directory || !workflowFile) return undefined
          if (definition.source === undefined) {
            if (definition.opaque) yield* Effect.logInfo(`${id}: not cached: its body is an Effect, which can't be told from another; write it as function* () { … }`)
            return undefined
          }
          const root = Trace.cacheRoot(directory)
          // A host traces the whole process, so there it is an input like any other.
          const variable = Trace.tracedEnvironment() ? undefined : (yield* ChangedVariable)(definition.source)
          if (variable !== undefined) {
            yield* Effect.logWarning(`${id}: not cached: ${variable}`)
            return undefined
          }
          // The whole environment, not the command's: which secrets are marked changes as steps run.
          const key = StepReplay.stepKey(id, relative(root, realpathSync(directory)), definition.source, StepReplay.moduleGraph(workflowFile, root), EventInputs.startedWith(),
            eventInput(event))
          if (key === undefined) {
            yield* Effect.logInfo("not cached: a Cloudflare credential is set without CLOUDFLARE_ACCOUNT_ID, so its account is unknown")
            return undefined
          }
          // A forced run never replays, but its pass is recorded for the next run.
          let opened = force
          let given: Record<string, string | undefined> | undefined
          let segment = 0
          const segmentKey = () => StepReplay.segmentKey(key, segment)
          const replay: StepAttemptReplay = {
            commands: [],
            uncached: false,
            why: undefined,
            touched: false,
            later: new Set(),
            split: () => {
              replay.later.clear()
              replay.touched = false
              given = undefined
              opened = force
              segment++
              // What the step read or ran before the question, it may still use after it.
              replay.commands.splice(0, Infinity, ...replay.commands.map(command => ({ ...command, silent: true as const })))
            },
            gate: Effect.suspend(() => {
              replay.touched = true
              given ??= givenTo(id)
              if (opened) return Effect.void
              opened = true
              const began = Date.now()
              const stored = StepReplay.readStep(root, segmentKey())
              const unknown = Object.keys(given).find(from => given![from] === undefined)
              const field = stored && EventInputs.changedField(event, stored.event)
              const value = stored && StepReplay.changedValue(given as Record<string, string>, stored.given)
              const changed = stored && Trace.changedInput(root, stored)
              const own = workflowCode.why ?? replay.why
              const [miss, why]: readonly [string?, Why?] = own !== undefined ? [own, { reason: "not-reusable", name: own }]
                : unknown !== undefined ? [`what ${unknown} gave it can't be compared`, { reason: "not-reusable", name: `what ${unknown} gave it can't be compared` }]
                : !stored ? ["no previous run", { reason: "no-earlier-pass" }]
                : field !== undefined ? [`the event's ${field} changed`, { reason: "setting-changed", name: `the event's ${field}` }]
                : value !== undefined ? [`what ${value} gave it changed`, { reason: "dependency-ran", step: value }]
                : changed !== undefined ? [`'${changed}' changed`, { reason: "inputs-changed", files: [changed] }] : []
              if (why) recordWhy(id, why)
              if (stored && changed !== undefined && why?.reason === "inputs-changed") replay.before = { record: stored, changed }
              if (stored) recordCall("compare what it read", began, Date.now(), id)
              if (miss !== undefined || !stored) return Effect.logInfo(`cache miss, ${miss}`)
              // What it used then, the steps after it and the host still depend on.
              for (const used of Object.keys(stored.event)) runtime.readEvent(id, used)
              Trace.restoreOutputs(root, stored)
              Trace.restored(secretWrites, root, stored)
              replayed = true
              stepReads.set(id, [stored])
              work.set(id, [ran({ root, silent: true, stdout: "", stderr: "", record: { ...stored, version: 10, command: "" } })])
              return Effect.andThen(noteWrites(Object.keys(stored.outputs)), Effect.forEach(stored.output, ({ command, stdout, stderr }) =>
                Effect.andThen(noteCommand(command), Effect.logInfo(`${command} ⚡ cached`)).pipe(
                  Effect.andThen(replayOutput("stdout", stdout)), Effect.andThen(replayOutput("stderr", stderr))), { discard: true })).pipe(
                Effect.andThen(Effect.die(new StepReplayed(decodeStepValue(root, stored.value)))))
            }),
          }
          return { replay, root, secretWrites, key: segmentKey, given: () => given ?? givenTo(id) }
        })
        /** Stores the step for a replay. Returns why not, where nothing said so yet. */
        const recordStep = (attempt: { replay: StepAttemptReplay; root: string; secretWrites: Trace.SecretWrites; key: () => string; given: () => Record<string, string | undefined> }, value: unknown): string | undefined => {
          const { replay, root, secretWrites, key } = attempt, given = attempt.given()
          const why = workflowCode.why ?? replay.why
          if (why !== undefined) return why
          // A step it started before its first command, and that ended after it, counts as a later one. Not the install: its files are inputs already (runStep).
          const later = laterWork(id, new Set([...replay.later, ...[...received.get(id)?.keys() ?? []].filter(from => !(from in given) && definitions.has(from) && definitions.get(from) !== actionDefinitions.get(workspace as object))]))
          if (typeof later === "string") return `what ${later} did after the step started isn't known`
          if (replay.uncached || Object.values(given).includes(undefined)) {
            recordNotKept(id, "")
            return
          }
          const combined = StepReplay.combine(root, [...workflowCode.commands, ...replay.commands, ...later.map(command => ({ ...command, silent: true as const }))].sort((a, b) => a.at - b.at), replay.whole)
          if (typeof combined === "string") return `'${combined}' changed while it ran`
          const stored = combined && encodeStepValue(root, value)
          if (!combined || !stored) {
            recordNotKept(id, "")
            return
          }
          const read = [...workflowCode.commands, ...replay.commands].filter(({ record }) => record?.command === "").flatMap(({ record }) => Object.keys(record!.files))
          for (const file of read) {
            const why = Trace.mayHoldSecret(secretWrites, root, file)
            if (why !== undefined) return `'${file}' may hold a secret: ${why}`
          }
          const secret = Trace.valueHoldsSecret(secretWrites, root, [value, givenValues(id)])
          if (secret !== undefined) return secret
          if (replay.before) {
            // The two records say which inputs differ, without looking at the files again.
            const { record: { files }, changed } = replay.before
            const others = Object.keys(files).filter(file => file !== changed && file in combined.files && files[file] !== combined.files[file])
            recordWhy(id, { reason: "inputs-changed", files: [changed, ...others.slice(0, 2)], fileCount: others.length + 1 })
          }
          stepReads.set(id, [combined])
          try {
            StepReplay.writeStep(root, key(), { version: 14, ...combined, given: given as Record<string, string>, event: EventInputs.recordEvent(event, eventFields(id)), value: stored })
          } catch {
            // The next run only loses the replay.
          }
        }

        const endedAt = () => new Date(node.shared?.endedAt ?? Date.now()).toISOString()
        // A step that ran no command still shows that it ran before it settles.
        const startedOnce = (stepId: string) => mode === "execute"
          ? emitEvent({ type: "step.status", workflowId, stepId, status: "running",
            optional: optionalSteps.has(stepId), timestamp: new Date().toISOString() })
          : Effect.void
        const commit = (value: unknown) => mode === "execute" && value instanceof Workspace
          ? workspacePersistence.commit({ stepId: id, workflowId, workspace: value })
          : Effect.succeed(value)
        const body = Effect.suspend(() => {
          if (mode === "execute") {
            runtime.sizes.started.set(id, runtime.sizes.asked.get(id))
            commandExecutor.prepareStep?.(id, runtime.sizes.asked.get(id))
          }
          const effect = definition.body
          const leaf = Effect.gen(function* () {
            // The run asked it already: every check of the run goes on with that one answer.
            if (mode === "execute" && definition.always && givenAnswer.has(id)) return givenAnswer.get(id)
            const attempt = yield* attemptReplay
            replayed = false
            delete node.codeRan
            received.delete(id)
            work.delete(id)
            stepReads.delete(id)
            const read = (field: string) => runtime.readEvent(id, field)
            const looked = (key: string) => { runtime.provided.looked.set(id, (runtime.provided.looked.get(id) ?? new Set()).add(key)) }
            const watched = Effect.provideService(Effect.provideService(Effect.andThen(order.begins, notesLooked(startsBody(Effect.provideService(effect, Container, undefined)), () => runtime.provided.before, looked)), WorkflowEvent, EventInputs.watchEvent(event, read)),
              Source, comparedSource(runtime, id, yield* Source, read, () => { if (attempt) attempt.replay.uncached = true }))
            const value = yield* Effect.provideService(watched, StepEnvironment, {
              stepId: id, bindings: new Map(), declared: new Map(), supported: commandExecutor.supportsEnv === true,
              ...(attempt ? { replay: attempt.replay } : {}),
            }).pipe(Effect.catchCauseIf(cause => Cause.squash(cause) instanceof StepReplayed,
              cause => Effect.succeed((Cause.squash(cause) as StepReplayed).value)), body => mode === "plan" ? planBody(runtime, id, body) : body)
            if (mode === "execute" && definition.always) foundAnswers.set(id, answerOf(value, node.commands.length || node.executedCommands ? askedByCommand : received.get(id)?.size || node.approvals.length ? "uses another step, so its answer isn't compared" : undefined))
            // A step that asked for approval never counts as another's work: a replay would skip the question.
            if (attempt && !replayed && !attempt.replay.uncached && node.approvals.length === 0 && attempt.replay.commands.every(({ record }) => record))
              work.set(id, attempt.replay.commands)
            if (attempt && !replayed) {
              // A step that performed no own operation is reused while its key and the checkout match.
              const checkout = !attempt.replay.touched && node.executedCommands === 0 && node.approvals.length === 0
                && (workflowCode.why ?? attempt.replay.why) === undefined
                ? StepReplay.checkoutKey(attempt.root, attempt.key() + JSON.stringify([...workflowCode.commands, ...attempt.replay.commands].map(({ record }) => [record?.files, record?.dirs]))) : undefined
              if (checkout === undefined) {
                const began = Date.now(), reason = recordStep(attempt, value)
                recordCall("keep what it read", began, Date.now(), id)
                if (reason !== undefined) recordNotKept(id, reason)
                if (reason !== undefined) yield* (reason.includes("may hold a secret") || reason.endsWith("isn't known") || reason.endsWith("replay wouldn't") ? Effect.logWarning : Effect.logInfo)(`${id}: not cached: ${reason}`)
              } else if (!force && StepReplay.checkedOut(attempt.root, checkout)) replayed = node.codeRan = true
              else StepReplay.rememberCheckout(attempt.root, checkout)
              // It ran no command: what its code read is all it did.
              const { commands, uncached, why } = attempt.replay
              if (node.commands.length === 0 && !uncached && why === undefined && commands.every(({ record }) => record
                && Object.keys(record.files).every(file => Trace.mayHoldSecret(attempt.secretWrites, attempt.root, file) === undefined))) stepReads.set(id, commands.map(({ record }) => record!))
            }
            return value
          })
          // A step yields its dependencies inside its body, so by default it can't sit in one
          // native checkpoint: the runtime retries and times the whole body, and each command
          // is its own checkpoint. "step" asks for one checkpoint around the body.
          if (mode === "execute" && actionExecutor && definition.options.checkpoint === "step" &&
            (definition.options.retries !== undefined || definition.options.timeout !== undefined)) {
            node.status = "running"
            const started = emitEvent({ type: "step.status", workflowId, stepId: id,
              status: "running", optional: optionalSteps.has(id), timestamp: new Date().toISOString() })
            return started.pipe(Effect.andThen(actionExecutor.execute({
              ...(allowsEnv ? { sensitive: true } : {}),
              stepId: id,
              options: definition.options,
              run: (attempt) => Effect.sync(() => {
                node.commands.length = 0
                node.approvals.length = 0
                bufferedEvents.set(id, [])
              }).pipe(
                Effect.andThen(leaf),
                Effect.flatMap(commit),
                Effect.map((value) => ({ value, commands: [...node.commands], events: [...bufferedEvents.get(id)!],
                  metadata: { artifacts: [...node.artifacts], secrets: [...node.secrets],
                    approvals: [...node.approvals] } })),
                Effect.provideService(Attempt, attempt),
                Effect.provideService(PolicyBody, true),
              ),
            })), Effect.tap((result) => {
              bufferedEvents.delete(id)
              return Effect.forEach(result.events ?? [], emitOutsideBody, { discard: true })
            }), Effect.ensuring(Effect.sync(() => { bufferedEvents.delete(id) })), Effect.map((result) => {
              node.commands.splice(0, node.commands.length, ...result.commands)
              if (result.metadata) {
                node.artifacts.splice(0, node.artifacts.length, ...result.metadata.artifacts)
                node.secrets.clear()
                for (const secret of result.metadata.secrets) node.secrets.add(secret)
                if (result.metadata.approvals) node.approvals.splice(0, node.approvals.length, ...result.metadata.approvals)
              }
              return result.value
            }))
          }
          return (commandExecutor.handlesStepOptions && !bodyPolicy(definition) ? leaf : withStepPolicy(leaf, definition.options))
            .pipe(Effect.flatMap(commit))
        })

        const resultRequest = { workflowId, stepId: id, event }
        let resultReused = false
        // Resolve before the body runs: a returned workspace contains the output
        // of its prerequisites, so a hit need not recreate those dependencies.
        // Rollback-bearing steps always execute their normal lifecycle.
        // A forced run still records, so the next run can reuse its fresh result.
        const reusableBody = mode === "execute" && stepResultCache && !definition.rollback && !definition.always
          ? (force ? Effect.undefined : cacheOrElse(() => stepResultCache.lookup(resultRequest), undefined)).pipe(
              Effect.flatMap((stored) => {
                if (stored !== undefined) {
                  resultReused = true
                  return Effect.succeed(stored.value)
                }
                return body.pipe(Effect.tap((value) =>
                  // A step that asked for approval never replays whole: that would skip the question.
                  nodes.get(id)?.approvals.length
                    ? Effect.void
                    : cacheOrElse(() => stepResultCache.record(resultRequest, value), undefined)))
              }),
            )
          : body
        const tracked = Effect.flatMap(Waiting, (waits) => { waits?.starts(id); return mode === "execute" ? Effect.andThen(enough(runtime, id, runtime.sizes.asked.get(id)), reusableBody) : reusableBody })

        const execution = mode === "execute" && definition.concurrency
          ? coordinator
            ? coordinate(coordinator, definition.concurrency, event,
              tracked.pipe(Effect.provideService(PolicyBody, true)))
            : Effect.fail(new WorkflowPlanError(`Step ${id} needs a shared concurrency coordinator`))
          : tracked
        return order.sequence(queued.pipe(Effect.andThen(execution))).pipe(
          Effect.provideService(CurrentStep, id),
          Effect.annotateLogs({ "ci.step": id, "ci.attempt": 1 }),
          Effect.tap((value) => Effect.sync(() => {
            outputs.set(id, value)
            if (mode === "execute" && value instanceof Workspace && node.kind !== "approval" && !node.approvals.length && definition !== actionDefinitions.get(workspace as object) && onlyChecksOut(runtime, definition)) node.checkedOut = true
          })),
          Effect.tap(() => {
            if (!definition.rollback) return Effect.void

            if (mode === "plan") {
              return runtime.registerRollback(
                id,
                definition.rollback.id,
                definition.rollback.effect,
              )
            }

            return runtime.registerRollback(
              id,
              definition.rollback.id,
              definition.rollback.effect,
            ).pipe(Effect.tap(() => Effect.sync(() => {
              completedRollbacks.push({
                primaryId: id,
                rollbackId: definition.rollback!.id,
                effect: definition.rollback!.effect,
              })
            })))
          }),
          Effect.tap(() => {
            const ran = node.status === "running"
            node.status = mode === "plan"
              ? "planned"
              : resultReused || node.shared?.reused || (replayed && node.executedCommands === 0)
              ? "reused"
              : node.verifiedCommands > 0 && node.executedCommands === 0
              ? "verified"
              : "complete"
            if (node.tasks && toolReused(node.status, { ...node.tasks, otherCommands: node.otherCommands })) render?.fromCache(id)

            return (node.status === "complete" && !ran ? startedOnce(id) : Effect.void).pipe(Effect.andThen(emitEvent({
              type: "step.status",
              workflowId,
              stepId: id,
              status: node.status,
              optional: optionalSteps.has(id),
              timestamp: endedAt(),
            })))
          }),
          Effect.onExit((exit) => {
            if (Exit.isSuccess(exit)) return Effect.void
            const cause = exit.cause
            const interrupted = !Cause.hasFails(cause) && !Cause.hasDies(cause)
            const error = Cause.squash(cause)
            const origin = failureOrigins.get(error)
            const ran = node.status === "running"
            // Something it needs failed: theirs, not its own, also when it comes wrapped or with others. A command of its own is its own.
            const theirs = origin ? origin !== id : unmet.has(id) && !(error instanceof CommandError && error.stepId === id)
            node.status = interrupted || error instanceof StepCanceled || error instanceof TaskStopped || theirs ? "skipped" : "failed"
            if (!interrupted && !origin) failureOrigins.set(error, id)
            if (node.status === "failed") runtime.failures.push(failedStep(id, error))

            const started = node.status === "failed" && !ran ? startedOnce(id) : Effect.void
            const status = emitEvent({
              type: "step.status",
              workflowId,
              stepId: id,
              status: node.status,
              optional: optionalSteps.has(id),
              timestamp: endedAt(),
            })
            // A native checkpoint can restore a CommandError without
            // rerunning its body. Emit only the failing command's typed data,
            // once at its origin, before status observers render the failure.
            if (error instanceof CommandError && error.stepId === id && error.output && node.status === "failed") {
              const output = boundedCommandOutput(error.output.stdout, error.output.stderr)
              return started.pipe(Effect.andThen(emitEvent({ type: "step.command.failed", workflowId, stepId: id,
                diagnostics: { version: 1, stepId: id, command: error.command, cwd: error.cwd,
                  exitCode: error.exitCode, output: { ...output, truncated: output.truncated || error.output.truncated } },
                timestamp: new Date().toISOString(),
              })), Effect.andThen(status))
            }
            if ((error instanceof CommandExecutionError || error instanceof CommandCheckpointError) &&
                error.stepId === id && node.status === "failed") {
              return started.pipe(Effect.andThen(emitEvent({ type: "step.command.unavailable", workflowId, stepId: id,
                stage: error.stage, timestamp: new Date().toISOString(),
              })), Effect.andThen(status))
            }
            return started.pipe(Effect.andThen(status))
          }),
          Effect.ensuring(Effect.flatMap(Waiting, (waits) => waits ? waits.ends(id) : Effect.void)),
        )
    }
    // Every node before this approval, as replay sees it: what the step depends on or
    // follows (transitively), the step's own work so far, and its earlier approvals.
    const upstreamOf = (stepId: string, node: RuntimeNode, suffix: string | number): ApprovalReplayInput["upstream"] => {
      const seen = new Set<string>()
      const upstream: Array<{ readonly id: string; readonly status: PlanNode["status"] }> = []
      const visit = (id: string): void => {
        for (const edge of [...edges, ...afterEdges]) {
          const [from, to] = edge.split("->") as [string, string]
          if (from === id && !seen.has(to)) {
            seen.add(to)
            // An install checks the packages on each run, so that it ran says nothing. The steps that use them say whether they changed.
            const install = to === "install" && definitions.get(to) === actionDefinitions.get(workspace as object)
            upstream.push({ id: to, status: install ? "reused" : nodes.get(to)?.status ?? "planned" })
            visit(to)
          }
        }
      }
      visit(stepId)
      const since = node.approvals.at(-1)?.after ?? 0
      if (node.commands.length > since) {
        upstream.push({ id: `${stepId} before ${suffix}`, status: node.executedCommands === 0 ? "reused" : "complete" })
      }
      for (const earlier of node.approvals) {
        upstream.push({ id: earlier.id, status: earlier.status === "reused" ? "reused" : "complete" })
      }
      return upstream
    }

    runtime = {
      definitions,
      ci,
      workflowId,
      mode,
      force,
      coordinator,
      nodes,
      failures: [],
      afterEdges,
      edges,
      optionalSteps,
      asks: new Map(),
      outputs,
      cache,
      addDependency: (parent, child) => Effect.gen(function* () {
        demanders.set(child, (demanders.get(child) ?? new Set()).add(parent))
        if (parent === "$workflow") return
        edges.add(`${parent}->${child}`)
        yield* emitEvent({
          type: "dependency.added",
          workflowId,
          stepId: parent,
          dependency: child,
          timestamp: new Date().toISOString(),
        })
      }),
      opening: (parent) => Effect.map(order.opening, (first) => first && !nodes.get(parent)?.commands.length && !nodes.get(parent)?.approvals.length),
      demand: (parent, child, ask = plainAsk) => Effect.flatMap(Together, (together) => order.demand(child, ask.live, () => parent.startsWith("$") || order.demanded(parent)).pipe(
        Effect.tap(({ before, holds, opens, behind }) => Effect.sync(() => {
          const did = nodes.get(parent), beside = together?.parent === parent ? together.ids.filter((id) => id !== child) : undefined
          if (mode === "plan") bodies.set(parent, [...bodies.get(parent) ?? [], { id: child, ask, opens: !!beside || (opens && !did?.commands.length && !did?.approvals.length), behind: did?.commands.length || did?.approvals.length || runtime.guess.called.has(parent) ? undefined : beside ? [] : behind, ...(beside?.length ? { beside } : {}) }])
          if (!holds) {
            // The first use counts, and in the order they came: a step's own demands before its next sibling's.
            const all = skippedOrder.get(parent) ?? new Map<string, ReadonlyArray<string>>()
            // A use the event skips counts only until one it doesn't.
            if (!all.has(child) || (ask.live && !liveSkipped.has(`${parent}->${child}`))) { all.delete(child); all.set(child, before) }
            if (ask.live) liveSkipped.add(`${parent}->${child}`)
            return void skippedOrder.set(parent, all)
          }
          for (const id of before) afterEdges.add(`${child}->${id}`)
          // Its body ran when a skipped use asked for it: what it demanded counts from here.
          const reach = (from: string) => { for (const [id, all] of skippedOrder.get(from) ?? [])
            if (runtime.asks.get(id)?.get(from)?.some((ask) => ask.live) && order.mark(id)) { for (const other of all) afterEdges.add(`${id}->${other}`); reach(id) } }
          reach(child)
        })),
        Effect.andThen(runtime.addDependency(parent, child)),
      )),
      bodies,
      settleOrder: () => { for (const all of skippedOrder.values()) for (const [id, before] of all) if (order.mark(id)) for (const other of before) afterEdges.add(`${id}->${other}`) },
      root: order.root,
      settleApprovals: Effect.suspend(() => Effect.forEach(approvals, approval => approval.did?.(approval, workAfter(approval)) ?? Effect.void, { discard: true })),
      guess,
      provided: { before: new Map(), to: new Map(), looked: new Map() },
      sizesContainers: commandExecutor.prepareStep !== undefined,
      sizes: { asked: new Map(), started: new Map() },
      usedByWorkflow: () => [...usedFields.get("$workflow") ?? []],
      receive: (stepId, from, value) => {
        if (mode === "execute") received.set(stepId, (received.get(stepId) ?? new Map()).set(from, value))
      },
      readEvent: (stepId, field) => {
        usedFields.set(stepId, (usedFields.get(stepId) ?? new Set()).add(field))
        EventInputs.reportField(field)
      },
      markOptional: (stepId) => Effect.sync(() => {
        optionalSteps.add(stepId)
      }),
      skip: (stepId, condition) => Effect.gen(function* () {
        const definition = definitions.get(stepId)
        if (!definition) {
          return yield* Effect.die(new Error(`Unknown CI step: ${stepId}`))
        }
        const node = nodes.get(stepId) ?? {
          id: stepId,
          artifacts: [],
          commands: [],
          approvals: [],
          secrets: new Set(),
          executedCommands: 0,
          verifiedCommands: 0,
          otherCommands: 0,
          status: "skipped" as const,
        }
        // Another use runs it: only this one goes without.
        if (node.status !== "skipped") return
        node.condition = condition
        nodes.set(stepId, node)
        yield* emitEvent({
          type: "step.status",
          workflowId,
          stepId,
          status: "skipped",
          optional: optionalSteps.has(stepId),
          timestamp: new Date().toISOString(),
        })
      }),
      registerRollback: (primaryId, rollbackId, rollback) => Effect.gen(function* () {
        const node = nodes.get(rollbackId) ?? {
          id: rollbackId,
          artifacts: [],
          commands: [],
          approvals: [],
          secrets: new Set(),
          executedCommands: 0,
          verifiedCommands: 0,
          otherCommands: 0,
          status: mode === "plan" ? "planned" as const : "skipped" as const,
        }
        node.rollbackFor = primaryId
        nodes.set(rollbackId, node)

        if (mode !== "plan") return

        // A rollback is planned in a sequence of its own, not after the primary's prerequisites.
        yield* order.sequence(rollback).pipe(
          Effect.provideService(CurrentStep, "$rollback"),
          Effect.asVoid,
        )
        const planned = nodes.get(rollbackId)
        if (planned) planned.rollbackFor = primaryId
      }),
      unwind: (original) => Effect.gen(function* () {
        if (mode !== "execute" || (original instanceof ApprovalError && hostedApprovals.has(original))) return

        const failedId = failureOrigins.get(original)
        const failedRollback = failedId
          ? definitions.get(failedId)?.rollback
          : undefined
        const rollbacks = [
          ...(failedId && failedRollback
            ? [{
                primaryId: failedId,
                rollbackId: failedRollback.id,
                effect: failedRollback.effect,
              }]
            : []),
          ...[...completedRollbacks].reverse().filter(
            ({ primaryId }) => primaryId !== failedId,
          ),
        ]
        const failures: Array<unknown> = []
        runtime.sizes.undoing = true

        for (const rollback of rollbacks) {
          yield* runtime.registerRollback(
            rollback.primaryId,
            rollback.rollbackId,
            rollback.effect,
          ).pipe(Effect.orDie)
          yield* order.sequence(rollback.effect).pipe(
            Effect.provideService(CurrentStep, "$rollback"),
            Effect.asVoid,
            Effect.catchCauseIf(cause => Cause.hasFails(cause) || Cause.hasDies(cause),
              cause => Effect.sync(() => { failures.push(Cause.squash(cause)) })),
          )
        }

        if (failures.length > 0) {
          return yield* Effect.fail(new RollbackError(
            failedId ?? "workflow",
            original,
            failures.length === 1 ? failures[0] : new AggregateError(failures),
          ))
        }
      }) as Effect.Effect<undefined, RollbackError>,
      requireSecret: (stepId, name) => Effect.sync(() => {
        const node = nodes.get(stepId)
        if (!node) throw new Error(`Missing plan node for ${stepId}`)
        node.secrets.add(name)
      }),
      recordArtifact: (stepId, artifact) => Effect.sync(() => {
        const node = nodes.get(stepId)
        if (!node) throw new Error(`Missing plan node for ${stepId}`)
        node.artifacts.push(artifact)
      }),
      needed: (parent) => { unmet.add(parent) },
      recoverOptional: (stepId) => Effect.gen(function* () {
        const node = nodes.get(stepId)
        // Asked for again, it failed and was let through before.
        if (node?.status === "warning") return true
        if (!node || node.status !== "failed") return false
        node.status = "warning"
        yield* emitEvent({
          type: "step.status",
          workflowId,
          stepId,
          status: node.status,
          optional: true,
          timestamp: new Date().toISOString(),
        })
        return true
      }),
      execute: (stepId, workspace, command, execOptions) => Effect.suspend(() => {
        const node = nodes.get(stepId)
        if (!node) return Effect.die(new Error(`Missing plan node for ${stepId}`))

        const first = execOptions?.[before]
        if (first && !commandExecutor.runsBefore?.(stepId)) {
          const { [before]: _, ...rest } = execOptions
          return runtime.execute(stepId, first.workspace, first.command, { [uncached]: true, ...(first.printed ? { [commandPrinted]: first.printed } : {}) }).pipe(
            Effect.andThen(runtime.execute(stepId, workspace, command, rest)))
        }
        // It counts as a command of the step either way, so a command keeps its place, which names it on a host.
        if (first) node.commands.push({ command: first.command, cwd: first.workspace.cwd })

        node.commands.push({ command: execOptions?.[displayedCommand] ?? command, cwd: workspace.cwd,
          ...(execOptions?.trace === false ? { trace: false as const } : {}) })
        const commandIndex = node.commands.length

        if (mode === "plan") {
          return Effect.succeed(workspace)
        }

        const started = node.status !== "running"
          ? (() => {
            node.status = "running"

            return emitEvent({
              type: "step.status",
              workflowId,
              stepId,
              status: "running",
              optional: optionalSteps.has(stepId),
              timestamp: new Date().toISOString(),
            })
          })()
          : Effect.void

        const bindings = execOptions?.[boundEnv]
        // Every check is side-effect free, so every check command may be reused. The adapter decides
        // what evidence it trusts: the same commit, or the same traced inputs. A traced or replayed
        // command is keyed by the command the step wrote, not by its wrapper.
        // Every step is reused by default, so every command but a CI.always step's asks.
        const stepDefinition = definitions.get(stepId)
        const asks = stepDefinition && !stepDefinition.always && !execOptions?.diagnostic && !execOptions?.[declaredEnv]
        const checkCacheRequest: CheckCacheRequest | undefined = asks
          ? { command: execOptions?.[displayedCommand] ?? command, event, stepId, workflowId, workspace,
            ...(bindings ? { envNames: [...bindings.keys()].sort() } : {}),
            ...(execOptions?.trace ? { trace: execOptions.trace } : {}) }
          : undefined
        const verified = execOptions?.[hostRan] ? Effect.succeed(true) : checkCache && checkCacheRequest && !force
          ? cacheOrElse(() => checkCache.lookup(checkCacheRequest), false)
          : Effect.succeed(false)

        return started.pipe(
          Effect.andThen(verified),
          Effect.tap(isVerified => isVerified || execOptions?.diagnostic ? Effect.void : sayMachine(workspace.cwd)),
          Effect.flatMap((isVerified) => {
            if (isVerified) {
              node.verifiedCommands++
              return Effect.succeed(workspace)
            }

            if (!execOptions?.diagnostic) {
              node.executedCommands++
              if (!execOptions?.[vitePlusTasks]) node.otherCommands++
              render?.command(stepId, execOptions?.[displayedCommand] ?? command)
            }
            const definition = definitions.get(stepId)
            const definitionOptions = definition?.options
            const redact = redactBound(bindings), written = execOptions?.[displayedCommand] ?? command
            // Only a profile reads it, so nothing here may stop the command.
            const script = execOptions?.diagnostic || !callsRead() ? undefined : quietly(() => scriptOf(Trace.cacheRoot(workspace.cwd), workspace.cwd, written))
            let inside: ReturnType<NonNullable<typeof script>["follow"]> | undefined
            return recorded(execOptions?.diagnostic ? undefined : `$ ${scrubSecrets(written)}`, stepId, whileOthersWait(onHeard => commandExecutor.execute({
              onHeard,
              ...(script ? { onStart: (pid: number) => { inside = quietly(() => script.follow(pid)) } } : {}),
              ...(bindings ? { bindings } : {}),
              ...(execOptions?.[declaredEnv] ? { declared: execOptions[declaredEnv] } : {}),
              ...(first ? { before: first } : {}),
              ...(execOptions?.[grantedSecrets] ? { secrets: execOptions[grantedSecrets] } : {}),
              ...(execOptions?.[givenAnswers] ? { answers: execOptions[givenAnswers] } : {}),
              command,
              ...(execOptions?.[displayedCommand] ? { shown: execOptions[displayedCommand] } : {}),
              commandIndex,
              onOutput: (stream, text) => {
                if (render) return render.output(stepId, stream, presentCacheHits(text))
                if (output !== "inherit") return
                if (stream === "stdout") process.stdout.write(presentCacheHits(text))
                else process.stderr.write(presentCacheHits(text))
              },
              options: {
                // The runtime already retries a one-phase step's whole body.
                ...(definitionOptions?.retries && !(definition && bodyPolicy(definition))
                  ? { retries: definitionOptions.retries }
                  : {}),
                ...(definitionOptions?.timeout === undefined
                  ? {}
                  : { timeout: definitionOptions.timeout }),
              },
              stepId,
              workflowId,
              workspace,
            }), message => new WorkflowOperationError(message)), async passed => {
              const found = await inside?.(passed)
              return found && { ...found, text: shortScript(redact(found.text)), ...(found.parts ? { parts: found.parts.slice(0, 20).map(part => ({ ...part, name: redact(part.name) })) } : {}) }
            }).pipe(
              // Adapters normally throw CommandError themselves (native runners
              // must fail before checkpointing). Never trust a returned nonzero
              // result as success or record reusable evidence for it.
              Effect.filterOrFail(result => result.exitCode === 0,
                result => new CommandError(stepId, command, workspace.cwd, result.exitCode,
                  undefined, boundedCommandOutput(result.stdout, result.stderr))),
              // Report the command as written, not the tracer or `vp run` wrapper that ran it.
              Effect.mapError(error => error instanceof CommandError && execOptions?.[displayedCommand]
                ? new CommandError(error.stepId, execOptions[displayedCommand], error.cwd, error.exitCode, error.details, error.output)
                : error),
              Effect.tap((result) => checkCache && checkCacheRequest
                ? cacheOrElse(() => checkCache.record(checkCacheRequest, result), undefined)
                : Effect.void),
              Effect.flatMap((result) => Effect.gen(function* () {
                execOptions?.[commandPrinted]?.(result)
                if (result.stdout) {
                  yield* emitEvent({
                    type: "step.output",
                    workflowId,
                    stepId,
                    stream: "stdout",
                    text: result.stdout,
                    timestamp: new Date().toISOString(),
                  })
                }
                if (result.stderr) {
                  yield* emitEvent({
                    type: "step.output",
                    workflowId,
                    stepId,
                    stream: "stderr",
                    text: result.stderr,
                    timestamp: new Date().toISOString(),
                  })
                }

                return workspace
              })),
            )
          }),
        )
      }),
      shared: {
        run: (workspace, command, shown, onOutput) => Effect.suspend(() => {
          const began = Date.now()
          return sayMachine(workspace.cwd).pipe(
            Effect.andThen(commandExecutor.execute({ command, shown, commandIndex: 1, options: {}, stepId: "$workflow", workflowId, workspace, onOutput: (_, text) => onOutput(text) })),
            Effect.ensuring(Effect.sync(() => recordCall(`$ ${scrubSecrets(shown)}`, began))))
        }),
        started: (stepId, command, at) => Effect.suspend(() => {
          nodes.get(stepId)!.status = "running"
          render?.command(stepId, scrubSecrets(command), at)
          return emitEvent({ type: "step.status", workflowId, stepId, status: "running", optional: optionalSteps.has(stepId), timestamp: new Date(at).toISOString() })
        }),
        output: (stepId, text) => render?.output(stepId, "stdout", `${text}\n`),
        ended: (stepId, { at, reused, output }) => Effect.suspend(() => {
          const node = nodes.get(stepId)!
          node.shared = { endedAt: at, reused }
          if (!reused) node.executedCommands++
          return output ? emitEvent({ type: "step.output", workflowId, stepId, stream: "stdout", text: output, timestamp: new Date(at).toISOString() }) : Effect.void
        }),
      },
      changed: (stepId, workspace, input) => Effect.suspend(() => {
        const patterns = pathPatterns(input)
        if (mode === "plan" || !workspaceChanges) return Effect.succeed(true)
        return cacheOrElse(() => workspaceChanges.changed({ workflowId, stepId, workspace, patterns })
          .pipe(Effect.timeout("30 seconds")), undefined).pipe(Effect.map(value => value !== false))
      }),
      readFile: (stepId, workspace, path) => workspaceFileSystem.readFile(workspace, path, stepId),
      exists: (stepId, workspace, path) => workspaceFileSystem.exists(workspace, path, stepId),
      checkpoint: (stepId, workspace, name) => {
        if (mode === "plan") {
          return Effect.succeed(new WorkspaceCheckpoint(
            name,
            workspace,
            { provider: "plan", value: undefined },
          ))
        }

        return workspacePersistence.checkpoint({
          name,
          stepId,
          workflowId,
          workspace,
        }).pipe(
          Effect.map((handle) => new WorkspaceCheckpoint(
            name,
            workspace.withRevision(handle),
            handle,
          )),
        )
      },
      restore: (stepId, checkpoint) => mode === "plan"
        ? Effect.succeed(checkpoint.workspace)
        : workspacePersistence.restore({ checkpoint, stepId, workflowId }),
      requestApproval: (stepId, request) => Effect.gen(function* () {
        const node = nodes.get(stepId)
        if (!node) return yield* Effect.die(new Error(`Missing plan node for ${stepId}`))

        // A workflow-body approval counts its position among the body's approvals ("<workflow> approval 2").
        const position = node.kind === "approval" ? Number(/ approval (\d+)$/.exec(stepId)?.[1] ?? 1) : node.approvals.length + 1
        const id = node.kind === "approval"
          ? `${workflowId}:${request.id ?? position}`
          : `${workflowId}:${stepId}:${request.id ?? position}`
        const replay = mode === "execute" ? yield* ApprovalReplay : undefined
        // The same question twice in a step is two questions: one yes doesn't answer both.
        const asked = node.approvals.some(({ key }) => key === approvalKey(request))
        const input: ApprovalReplayInput = {
          stepId: node.kind === "approval" ? workflowId : stepId,
          approval: { id, key: asked ? approvalKey({ ...request, id }) : approvalKey(request), request },
          source: definitions.get(stepId)?.source,
          upstream: mode === "execute" ? upstreamOf(stepId, node, request.id ?? position) : [],
          force,
          event,
        }
        const approval: { -readonly [K in keyof PlanApproval]: PlanApproval[K] } = {
          id,
          key: input.approval.key,
          title: request.title,
          summary: request.summary ?? "",
          after: node.commands.length,
          status: mode === "plan" ? "planned" : "waiting",
          ...(mode === "plan" && planGuesses.count !== guessesBefore ? { guessed: true as const } : {}),
        }
        node.approvals.push(approval)

        if (!replay) {
          return { decision: "approved" as const }
        }

        if ((yield* replay.decide(input)) === "replay") {
          approval.status = "reused"
          approvals.push({ ...input, node: stepId, did: replay.did })
          if (output === "inherit") process.stdout.write(`✓ ${request.title} ⚡ previously approved\n`)
          yield* emitEvent({
            type: "approval.resolved",
            workflowId,
            stepId,
            requestId: id,
            title: request.title,
            decision: "approved",
            replayed: true,
            timestamp: new Date().toISOString(),
          })
          return { decision: "approved" as const }
        }

        if (!approvalHandler) {
          return yield* Effect.fail(new ApprovalError(
            stepId,
            "unavailable",
            `No approval handler is available for ${stepId}`,
          ))
        }

        // The command is the approval: only a host that runs it in the approver's terminal may answer.
        if (request.command && !approvalHandler.runsCommands) {
          return yield* Effect.fail(new ApprovalError(stepId, "unavailable",
            `${[request.title, request.summary].filter(Boolean).join(" ")}\n  Approve: ${request.command.join(" ")}`))
        }

        const runtimeRequest: ApprovalRuntimeRequest = { ...request, summary: request.summary ?? "", requestId: id, stepId, workflowId, key: input.approval.key }
        // A link can't answer another system's 2FA, so a request with a command gets no links.
        const links = approvalHandler.links && !request.command ? yield* approvalHandler.links(runtimeRequest) : undefined
        yield* emitEvent({
          type: "approval.requested",
          workflowId,
          stepId,
          requestId: id,
          approval: request,
          ...(links ? { links } : {}),
          timestamp: new Date().toISOString(),
        })
        const result = yield* approvalHandler.request(runtimeRequest).pipe(
          Effect.mapError((error) => error instanceof ApprovalError
            ? error
            : new ApprovalError(stepId, "unavailable", String(error))),
          Effect.catchIf((error) => hostedApprovals.has(error), (error) => Effect.flatMap(Waiting, (waits) => waits ? waits.ask(stepId, error) : Effect.fail(error))),
        )
        approval.status = result.decision
        yield* emitEvent({
          type: "approval.resolved",
          workflowId,
          stepId,
          requestId: id,
          title: request.title,
          decision: result.decision,
          ...(result.actor ? { actor: result.actor } : {}),
          ...(result.via ? { via: result.via } : {}),
          timestamp: new Date().toISOString(),
        })
        if (result.decision !== "approved") {
          return yield* Effect.fail(new ApprovalError(
            stepId,
            "rejected",
            `${stepId} was rejected${result.actor ? ` by ${result.actor}` : ""}`,
          ))
        }
        // Only an approval is remembered: a refusal always asks again.
        yield* replay.approved(input)
        approvals.push({ ...input, node: stepId, did: replay.did })
        return result
      }),
    }

    return runtime
  })

export interface RunOptions {
  /** Shared by runs targeting the same repository. Required for concurrency groups. */
  readonly coordinator?: StepCoordinator
  readonly actionExecutor?: ActionExecutor
  readonly approval?: ApprovalHandler
  readonly ci?: boolean
  readonly executor?: CommandExecutor
  readonly env?: string
  /** What started the run. Defaults to a local `Push`, as a plain `effect-ci run` is. */
  readonly event?: Event
  readonly mode?: WorkflowPlan["mode"]
  readonly onAttempt?: WorkflowAttemptHandler
  /** Required event persistence/reporting. Failure remains authoritative. */
  readonly onEvent?: RuntimeEventHandler
  /** Explicit, bounded presentation-only destinations. Never approval/persistence. */
  readonly observers?: RuntimeObservers
  readonly output?: "inherit" | "silent"
  /** How concurrent steps' output reads in a terminal: line by line with each step's name, or one step at a time. */
  readonly log?: StepRenderLayout
  readonly rerun?: WorkflowRerun
  readonly secrets?: SecretResolver
  readonly source?: SourceService
  readonly workspacePersistence?: WorkspacePersistence
  readonly workspaceFileSystem?: WorkspaceFileSystem
  readonly checkCache?: CheckCache
  readonly stepResultCache?: StepResultCache
  /** Skip check and step-result cache lookups. Results are still recorded. */
  readonly force?: boolean
  readonly workspaceChanges?: WorkspaceChangeProvider
  /** The run's page, such as its GitHub Actions run. Notifiers link it. */
  readonly detailsUrl?: string
}

export interface RunConfiguration extends RunOptions {
  readonly dispose?: () => Promise<void>
}

const toPlan = (
  workflowId: string,
  runtime: RuntimeShape,
  environment: string,
): WorkflowPlan => {
  const dependencies = new Map<string, Array<string>>()
  for (const edge of runtime.edges) {
    const [parent, child] = edge.split("->") as [string, string]
    const children = dependencies.get(parent) ?? []
    children.push(child)
    dependencies.set(parent, children)
  }

  // Each use of a step holds when all its gates do and what uses it runs. A step runs when one use holds,
  // and may fail only if every use that holds lets it.
  const usesOf = (id: string) => [...runtime.asks.get(id) ?? []].flatMap(([by, asks]) => asks.map((ask) => ({ by, ask })))
  const runs = new Set<string>()
  const reach = (by: string) => {
    for (const [id, asks] of runtime.asks) if (!runs.has(id) && asks.get(by)?.some((ask) => ask.live)) { runs.add(id); reach(id) }
    // A prerequisite the step's definition names, not its body.
    for (const id of dependencies.get(by) ?? []) if (!runs.has(id) && !runtime.asks.get(id)?.has(by)) { runs.add(id); reach(id) }
  }
  for (const by of ["$workflow", "$rollback"]) reach(by)
  const holds = ({ by, ask }: { readonly by: string; readonly ask: Ask }) => ask.live && (by.startsWith("$") || runs.has(by))
  const asksOf = (id: string): ReadonlyArray<Ask> => {
    const uses = usesOf(id), held = uses.filter(holds)
    return (held.length ? held : uses).map(({ ask }) => ask)
  }
  const conditionOf = (node: RuntimeNode, seen: ReadonlySet<string> = new Set()): Condition | undefined => {
    const uses = usesOf(node.id)
    if (!uses.length || runtime.mode !== "plan") return node.condition
    const held = uses.filter(holds)
    const gates = held.length ? held.map(({ ask }) => ask.conditions) : uses.filter(({ by }) => !seen.has(by)).map(({ by, ask }) => {
      // What uses it is skipped too: its gates are this step's.
      const outer = by.startsWith("$") || runs.has(by) ? undefined : conditionOf(runtime.nodes.get(by) ?? node, new Set([...seen, node.id]))
      return outer ? [outer, ...ask.conditions] : ask.conditions
    }).filter((conditions) => conditions.length > 0)
    if (held.length && gates.some((conditions) => !conditions.length)) return undefined
    // Nothing that runs uses it.
    if (!gates.length) return Condition.any()
    const conditions = [...new Map(gates.map((all) => all.length === 1 ? all[0]! : Condition.all(...all))
      .map((condition) => [JSON.stringify(condition), condition] as const)).values()]
    return conditions.length === 1 ? conditions[0] : Condition.any(...conditions)
  }
  /** Only steps this event skips use it. */
  const isUnused = (id: string) => usesOf(id).length > 0 && usesOf(id).every(({ by, ask }) => ask.live && !by.startsWith("$") && !runs.has(by))
  const isOptional = (id: string) => runtime.optionalSteps.has(id) && asksOf(id).every((ask) => ask.optional)
  runtime.settleOrder()

  const after = new Map<string, Array<string>>()
  for (const edge of runtime.afterEdges) {
    const [parent, child] = edge.split("->") as [string, string]
    const children = after.get(parent) ?? []
    children.push(child)
    after.set(parent, children)
  }

  const ordered: Array<RuntimeNode> = []
  const visited = new Set<string>()
  const visit = (id: string) => {
    if (visited.has(id)) return
    visited.add(id)
    const prerequisites = [
      ...(dependencies.get(id) ?? []),
      ...(after.get(id) ?? []),
    ]
    for (const dependency of [...new Set(prerequisites)].sort()) visit(dependency)
    const node = runtime.nodes.get(id)
    if (node) ordered.push(node)
  }
  for (const id of [...runtime.nodes.keys()].sort()) visit(id)

  // An ordering edge that a dependency or another path already implies adds nothing.
  const before = (id: string) => [...(dependencies.get(id) ?? []), ...(after.get(id) ?? [])]
  const reaches = (from: string, to: string, seen = new Set<string>()): boolean =>
    from === to || (!seen.has(from) && !!seen.add(from) && before(from).some((next) => reaches(next, to, seen)))
  const implied = (id: string, target: string) => (dependencies.get(id) ?? []).includes(target) ||
    before(id).some((other) => other !== target && reaches(other, target))

  return {
    workflowId,
    environment,
    mode: runtime.mode,
    nodes: ordered.map((node) => ({ node, condition: conditionOf(node) })).map(({ node, condition }) => ({
      id: node.id,
      after: [...(after.get(node.id) ?? [])].filter((id) => !implied(node.id, id)).sort(),
      dependencies: [...(dependencies.get(node.id) ?? [])].sort(),
      commands: [...node.commands],
      artifacts: [...node.artifacts],
      ...(condition ? { condition } : {}),
      ...(condition && isUnused(node.id) ? { unused: true as const } : {}),
      ...(node.rollbackFor ? { rollbackFor: node.rollbackFor } : {}),
      ...(node.approvals.length ? { approvals: node.approvals.map((approval) => ({ ...approval })) } : {}),
      ...(node.kind ? { kind: node.kind } : {}),
      optional: isOptional(node.id),
      ...(isProvided(runtime, node.id) ? { provided: true as const } : exportNames.has(runtime.definitions.get(node.id) ?? node) ? { target: exportNames.get(runtime.definitions.get(node.id)!)! } : asLoaded(node.id, runtime.definitions.get(node.id)) ? { loaded: true as const } : {}),
      ...(madeInRun(runtime.definitions.get(node.id)) ? { inline: true as const } : {}),
      ...(runtime.guess.unsure.has(node.id) ? { unsure: true as const } : {}),
      ...setBy(runtime.definitions.get(node.id)),
      ...(runtime.definitions.get(node.id)?.always ? { always: true as const } : {}),
      ...(node.failure ? { failure: true as const } : {}),
      ...(runtime.sizes.asked.has(node.id) ? { container: runtime.sizes.asked.get(node.id)! } : {}),
      options: runtime.definitions.get(node.id)?.options ?? {},
      secrets: [...node.secrets].sort(),
      ...(node.tasks ? { tasks: { ...node.tasks, otherCommands: node.otherCommands } } : {}),
      ...(node.codeRan ? { codeRan: true as const } : {}),
      ...(node.checkedOut ? { onlyChecksOut: true as const } : {}),
      ...(node.shared ? { tool: "turborepo" as const } : {}),
      status: node.status,
    })),
  }
}

const planAgain: (workflow: Workflow<any>, options: RunOptions) => Effect.Effect<{ readonly plan: WorkflowPlan }, unknown> = (workflow, options) => interpret(workflow, "plan", options)
const interpret = <A>(
  workflowDefinition: Workflow<A>,
  mode: WorkflowPlan["mode"],
  options: RunOptions,
) => Effect.suspend(() => {
  const local = options.workspacePersistence ? undefined : makeLocalWorkspacePersistence()
  return Effect.gen(function* () {
    const environment = options.env ?? "development"
    const event: Event = options.event ?? Event.Push({ raw: { provider: "local" } })
    // A host says it for the names the plan showed it. For any other it is unknown, so the step fails.
    const absent: SecretResolver["absent"] = (name) => options.executor || typeof process === "undefined" ? undefined
      : !onHost() ? givenVariable(name) === undefined ? "unset" : undefined
      : givenVariable("EFFECT_CI_ENV_WITHHELD")?.split(",").includes(name) ? "withheld"
      : givenVariable("EFFECT_CI_ENV_UNSET")?.split(",").includes(name) ? "unset" : undefined
    const secrets: SecretResolver = options.secrets ?? {
      allowEnv: options.executor || typeof process === "undefined" ? [] :
        givenVariable("EFFECT_CI_ENV")?.split(",").map((name: string) => name.trim()).filter(Boolean) ?? [],
      absent,
      resolve: (name) => {
        const value = typeof process === "undefined" ? undefined : givenVariable(name)
        return value === undefined
          ? Effect.fail(onHost() && !absent(name) ? new SecretError(name, `${name} isn't given to this step. ${notPlanned}`)
            : new SecretError(name, absent(name) === "unset" ? `${notSet(name)}.` : undefined))
          : Effect.succeed(Redacted.make(value, { label: name }))
      },
    }
    const report = makeEventEmitter(options.onEvent, options.observers)
    // Notifiers are presentation: planning never posts, and delivery follows required reporting.
    const notifiers = mode === "execute"
      ? yield* makeNotifiers(notifiersOf(workflowDefinition).filter(layer => !onHost() || !(slackChannel in layer)), { resolve: secrets.resolve }, yield* Effect.scope, {
        ...(event.source?.kind === "git" ? { repository: event.source.repository } : {}),
        ...(event.sha ? { revision: event.sha } : {}),
        ...(options.detailsUrl ? { url: options.detailsUrl } : {}),
      }, Effect.map(ReadStepsAhead, (read) => read(event)))
      : undefined
    const timings = makeStepTimings()
    // Inherited output reads as headers, prefixed lines and footers (step-render.ts).
    const render = (options.output ?? "inherit") === "inherit" && typeof process !== "undefined"
      ? makeStepRenderer({
        write: (line, stream) => { (stream === "stdout" ? process.stdout : process.stderr).write(`${line}\n`) },
        color: !!process.stdout.isTTY && process.env.NO_COLOR === undefined && process.env.FORCE_COLOR !== "0",
        layout: options.log ?? "prefixed",
      })
      : undefined
    // Each approval's title, to say how it was answered.
    const asked = new Map<string, string>()
    const observe = (event: RuntimeEvent) => Effect.sync(() => {
      if (event.type === "approval.requested") asked.set(`${event.stepId}\0${event.requestId}`, event.approval.title)
      // A replayed approval already printed "⚡ previously approved".
      if (event.type === "approval.resolved" && !event.replayed) {
        const title = asked.get(`${event.stepId}\0${event.requestId}`)
        if (title) render?.approval(event.stepId, title, event.decision,
          event.actor ? `by ${event.actor}` : event.via ? `via ${event.via}` : undefined,
          isOwnQuestion(event.workflowId, event.stepId))
      }
      if (event.type !== "step.status") return
      const at = Date.parse(event.timestamp)
      timings.status(event.stepId, event.status, at)
      render?.status(event.stepId, event.status, at)
    })
    const emitEvent = (event: RuntimeEvent) => observe(event).pipe(Effect.andThen(
      notifiers ? Effect.andThen(report(event), notifiers.publish(event)) : report(event)))
    const startedAt = new Date().toISOString()
    const previous = options.rerun?.previous

    if (previous && previous.workflowId !== workflowDefinition.id) {
      return yield* Effect.fail(new WorkflowPlanError(
        `Cannot rerun ${previous.workflowId} as ${workflowDefinition.id}`,
      ))
    }

    const selection = previous
      ? planRerun(previous.plan, options.rerun?.steps ?? [])
      : undefined
    const attemptNumber = previous ? previous.number + 1 : 1
    const attemptId = `${workflowDefinition.id}:${attemptNumber}:${globalThis.crypto.randomUUID()}`

    yield* emitEvent({
      type: "workflow.started",
      workflowId: workflowDefinition.id,
      environment,
      mode,
      timestamp: new Date().toISOString(),
    })

    const sourceQueries = makeSourceQueries(options.source ?? localSource, {
      executor: options.executor ?? makeLocalCommandExecutor(options.output),
      workflowId: workflowDefinition.id, event, mode,
    })
    const runtime = yield* makeRuntime(
      workflowDefinition.id,
      options.ci ?? (typeof process !== "undefined" && process.env.CI !== undefined),
      mode,
      options.output ?? "inherit",
      emitEvent,
      event,
      options.approval,
      options.executor ?? makeLocalCommandExecutor(options.output),
      options.workspaceFileSystem,
      options.workspacePersistence ?? local!.persistence,
      options.checkCache,
      previous && selection ? { previous, selection } : undefined,
      options.actionExecutor,
      options.stepResultCache,
      options.workspaceChanges,
      options.force,
      options.coordinator,
      !!options.secrets?.allowEnv?.length,
      render,
    )
    let workflowApprovals = 0
    const approval: ApprovalService = {
      request: (request) => Effect.gen(function* () {
        const currentRuntime = yield* Runtime
        const stepId = yield* CurrentStep
        if (stepId !== "$workflow") {
          // An approval ends a segment: the step never replays whole across it, and the work after
          // it decides at its own first operation.
          ;(yield* ownReplay)?.split()
          return yield* currentRuntime.requestApproval(stepId, request)
        }
        // In a workflow body the approval is its own node: what the workflow yielded before
        // it comes first, and what it yields after waits for the answer.
        workflowApprovals++
        // A plan runs no command, so this text may not be what a run would ask: then only a whole run may ask it.
        const unsure = currentRuntime.mode === "plan" && /undefined|\[object Object\]/.test(Object.values(request).flat().join("\n"))
        const id = workflowApprovals === 1 ? `${workflowDefinition.id} approval` : `${workflowDefinition.id} approval ${workflowApprovals}`
        if (unsure) currentRuntime.guess.unsure.add(id)
        return yield* runStep<ApprovalResult>({
          id,
          options: {},
          body: Effect.gen(function* () {
            const ownRuntime = yield* Runtime
            const own = yield* CurrentStep
            const node = ownRuntime.nodes.get(own)
            if (node) node.kind = "approval"
            return yield* ownRuntime.requestApproval(own, request)
          }),
        }).pipe(Effect.mapError((error) => unlooked(error) || error instanceof ApprovalError ? error as ApprovalError : new ApprovalError(id, "unavailable", String(error))))
      }),
    }
    for (const name of secrets.allowEnv ?? []) markedSecrets.names.add(name)
    const secretWrites = Trace.secretWrites(markedSecrets.values)
    runningWorkflows++
    const needs = yield* StepsNeeded, needed = needs.ids.length ? { ids: new Set(needs.ids), fail: needs.failed, failed: yield* Deferred.make<never, unknown>(), over: false } : undefined
    const waits = mode === "execute" && options.approval ? makeWaits(yield* Deferred.make<never, unknown>()) : undefined
    const { execute } = runtime
    if (waits) Object.assign(runtime, { execute: (...args: Parameters<typeof execute>) => waits.command(args[0], execute(...args)) } satisfies Pick<RuntimeShape, "execute">)
    /** What ends the workflow from outside its code. */
    const ends = [...(needed ? [needed.failed] : []), ...(waits ? [waits.stopped] : [])]
    // Every step the CLI runs is in one folder. With an executor, each has its own.
    const turns = mode === "execute" && !options.executor && typeof process !== "undefined" ? firstTurns(Trace.cacheRoot(process.cwd()), onHost() ? hostFiles(Trace.cacheRoot(process.cwd()), previous) : undefined, Number(givenVariable("EFFECT_CI_TURN_SILENCE_MS")) || undefined) : undefined
    const hosted = turns?.run.files
    const evaluate = <A, E, R>(effect: Effect.Effect<A, E, R>) => runtime.root(effect).pipe(
      Effect.provideService(Needed, needed),
      Effect.provideService(Waiting, waits),
      Effect.provideService(Runtime, runtime),
      Effect.provideService(CurrentStep, "$workflow"),
      Effect.provideService(FolderTurns, turns),
      Effect.provideService(PolicyBody, false),
      Effect.provideService(Attempt, 1),
      Effect.provideService(Source, askedSource(runtime, workflowSource(sourceQueries), (question, answer) => runtime.receive("$workflow", question, answer))),
      Effect.provideService(WorkflowEvent, EventInputs.watchEvent(event, field => runtime.readEvent("$workflow", field))),
      Effect.provideService(Approval, approval),
      Effect.provideService(SecretStore, secrets),
      Effect.provideService(SecretWrites, secretWrites),
    )
    const failed = mode === "plan" ? yield* ChecksAsked : undefined, limit = yield* PlanLimit
    /** On a host, code that never ends (a promise nothing settles) ends the plan. */
    const limited = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E | WorkflowPlanError, R> => !failed ? effect : Effect.flatMap(Effect.forkDetach(effect), (fiber) =>
      Fiber.join(fiber).pipe(
        Effect.timeoutOrElse({ duration: limit, orElse: () => Effect.fail(new WorkflowPlanError(`its code didn't end in ${limit / 1000} s. A plan runs no command, so ci.ts waits for something else: do that inside a command`)) }),
        Effect.ensuring(Effect.sync(() => { fiber.interruptUnsafe() }))))
    /** The workflow's code, noting what is around it. */
    const own = Effect.contextWith((around: Context.Context<never>) => { runtime.provided.before = new Map(around.mapUnsafe); return workflowDefinition.effect })
    const ended = !ends.length ? limited(own) : Effect.forkDetach(own).pipe(
      Effect.flatMap((fiber) => Effect.raceAllFirst([Fiber.join(fiber), ...ends.map((end) => Deferred.await(end))]).pipe(
        // Not waited for once a needed step failed: a finalizer may wait for that step. The process ends when its commands have.
        Effect.ensuring(Effect.suspend(() => needed?.over ? Effect.sync(() => { fiber.interruptUnsafe() }) : Fiber.interrupt(fiber))))),
      // Code that gave up on the answer (`Effect.timeout`) ended without it.
      Effect.exit, Effect.flatMap((exit) => waits?.error() ? Effect.fail(waits.error()) : exit))
    const evaluated = yield* evaluate(ended.pipe(
      // `Effect.validate` lets concurrent actions finish and fails with every error.
      // A failure shared by several branches is one failure.
      Effect.mapError((error) => Array.isArray(error) && error.length > 0 ? failedTogether(error) : error),
      Effect.catchCauseIf(cause => Cause.hasFails(cause) || Cause.hasDies(cause),
        cause => runtime.unwind(Cause.squash(cause)).pipe(
          Effect.provideService(Needed, undefined),
          Effect.flatMap(() => Effect.failCause(cause)),
        )),
    )).pipe(
      // A plan runs no command, and its sandbox refuses the read of `.git` this starts with.
      Effect.ensuring(Effect.suspend(() => mode === "execute" ? runtime.settleApprovals : Effect.void)),
      Effect.ensuring(Effect.suspend(() => mode !== "execute" ? Effect.void : Effect.forEach([...Trace.endWrites(secretWrites)].flatMap(([value, files]) =>
        placeholderNote(value, files.filter(file => !file.startsWith(".effect-ci/"))) ?? []), note => Effect.logWarning(note), { discard: true }))),
      Effect.exit,
      Effect.ensuring(Effect.sync(() => { runningWorkflows-- })),
    )
    /** The plan's code failed after a step got no answer from the network. With one it may go on, so a run decides. */
    const blind = mode === "plan" && Exit.isFailure(evaluated) && runtime.guess.called.size > 0 && (Cause.hasFails(evaluated.cause) || Cause.hasDies(evaluated.cause)) &&
      !(Cause.squash(evaluated.cause) instanceof WorkflowPlanError || Cause.squash(evaluated.cause) instanceof ImageRequiredError)
    const result = runtime.repeated ? Exit.fail(runtime.repeated) : blind ? Exit.succeed(undefined as A) : evaluated
    /** The steps `from` asks for in this event, and those they ask for. */
    const below = (from: string, all = new Set<string>()): ReadonlySet<string> => {
      for (const demand of runtime.bodies.get(from) ?? []) if (demand.ask.live && !all.has(demand.id)) { all.add(demand.id); below(demand.id, all) }
      return all
    }
    /** `from` does nothing before `id`, but what `earlier` says. */
    const opens = (from: string, id: string, earlier: (other: string) => boolean): boolean => {
      const live = (runtime.bodies.get(from) ?? []).filter((demand) => demand.ask.live)
      return live.some((demand) => demand.opens && (demand.id === id || opens(demand.id, id, earlier)) &&
        (demand.beside ?? []).every((other) => other === id || earlier(other) || !live.some((each) => each.id === other)))
    }
    const first = [...new Set((runtime.bodies.get("$workflow") ?? []).filter((demand) => demand.ask.live).map((demand) => demand.id))]
    const installs = runtime.definitions.get("install") === actionDefinitions.get(workspace as object) ? ["install"] : []
    const found = failed && (yield* planChecks(failed, first,
      { // Every Container installs before anything else, so nothing has to wait for the install by itself.
        opens: (from, id, earlier) => installs.includes(id) || opens(from, id, earlier), runs: (id) => below(id) },
      (gate) => Effect.suspend(() => { workflowApprovals = 0; runningWorkflows++; return evaluate(settled(own.pipe(Effect.provideService(PlanGate, gate)), gate)) }).pipe(
        Effect.ensuring(Effect.sync(() => { runningWorkflows-- })))))
    const late = found?.limited?.[0]
    if (late !== undefined) return yield* Effect.fail(new LimitAroundStep(`ci.ts stops waiting for step ${late} after a time (Effect.timeout, or a race with a sleep), which a host can't do from outside the step. Make it the step's own: CI.step(${JSON.stringify(late)}, …, { timeout: "10 minutes" })`))

    /** `from` does nothing before it asks `id`, but install and ask others like it. */
    const asksFirst = (from: string, id: string, others: ReadonlyArray<string>): boolean => (runtime.bodies.get(from) ?? []).some(({ ask, behind, id: next }) => ask.live && !ask.conditions.length &&
      behind?.every((other) => installs.includes(other) || others.includes(other)) && (next === id || asksFirst(next, id, others)))
    /** `CI.always` steps that only ask something: they run no command and use no other step, so what they return is all they give. A run says whether that is so. */
    const questions = !found ? [] : [...runtime.nodes.values()].flatMap(({ id, commands, approvals, artifacts, rollbackFor }) => {
      const definition = runtime.definitions.get(id)
      return definition?.always && !commands.length && !approvals.length && !artifacts.length && !rollbackFor && !madeInRun(definition) && !runtime.bodies.get(id)?.length &&
        [...runtime.asks.get(id)?.values() ?? []].flat().every((ask) => !ask.conditions.length && !ask.optional) ? [id] : []
    })
    const separate: Array<string> = []
    // Where the code goes on without the answer, only that code knows with what: the check asks for itself then.
    for (const id of questions) if (found!.checks.some((check) => check.id !== id && check.runs.includes(id)) &&
      Exit.isFailure(yield* Effect.exit(planAgain(workflowDefinition, { ...options, output: "silent", onEvent: () => {}, onAttempt: () => {} }).pipe(
        Effect.provideService(Fails, id), Effect.provideService(ChecksAsked, undefined))))) separate.push(id)
    /** The one step `from` starts with, whatever happens: nothing it did before can have changed what that step does. */
    const startsWith = (from: string): { readonly opens?: string } => {
      const demand = (runtime.bodies.get(from) ?? []).find(({ ask, id }) => ask.live && !installs.includes(id))
      return demand && !demand.beside && !demand.ask.conditions.length && !demand.ask.optional && demand.behind?.every((other) => installs.includes(other)) ? { opens: demand.id } : {}
    }
    const every = found && withQuestions(found, separate, (check, id) => asksFirst(check, id, separate))
    const next = every && { ...every, checks: every.checks.map((check) => ({ ...check, ...startsWith(check.id) })) }

    // A step gave the workflow what it got from the network: only a run knows that, and what the workflow does with it.
    if (blind) for (const id of runtime.guess.called) runtime.guess.unsure.add(id)

    // `if (changed) yield* deploy` may end the workflow: with another value, does it ask for something else?
    if (mode === "plan" && !runtime.guess.unsure.size && !(yield* Instead)) for (const id of runtime.guess.given) for (const value of [undefined, true, ...bodyTexts]) {
      if (runtime.guess.unsure.size) break
      const again = yield* Effect.exit(planAgain(workflowDefinition, { ...options, output: "silent", onEvent: () => {}, onAttempt: () => {} }).pipe(
        Effect.provideService(Instead, { id, value }), Effect.provideService(ChecksAsked, undefined)))
      if (Exit.isFailure(again) ? Exit.isSuccess(result) : again.value.plan.nodes.length !== runtime.nodes.size || again.value.plan.nodes.some((node) => !runtime.nodes.has(node.id))) runtime.guess.unsure.add(id)
    }

    const planned = toPlan(
      workflowDefinition.id,
      runtime,
      environment,
    )
    const plan: WorkflowPlan = { ...planned, ...(next ? { next } : {}), nodes: planned.nodes.map(node => timings.durations.has(node.id)
      ? { ...node, durationMs: timings.durations.get(node.id)! } : node) }
    const completedAt = new Date().toISOString()
    // Without it, no step after the answer may use what these wrote.
    const files = hosted && waits?.error() ? yield* Effect.promise(() => hosted.record().catch(() => undefined)) : undefined
    const attempt = Object.freeze({
      id: attemptId,
      number: attemptNumber,
      workflowId: workflowDefinition.id,
      ...(previous ? { previousAttemptId: previous.id } : {}),
      requested: Object.freeze([...(selection?.requested ?? [])]),
      plan,
      outputs: Object.freeze(Object.fromEntries([...runtime.outputs].filter(([id]) => waits?.keeps(id) ?? true))),
      conclusion: Exit.isFailure(result) ? "failure" as const : "success" as const,
      startedAt,
      completedAt,
      ...(files ? { files } : {}),
    }) satisfies WorkflowAttempt
    yield* emitEvent({
      type: "workflow.plan",
      workflowId: workflowDefinition.id,
      plan,
      timestamp: new Date().toISOString(),
    })

    if (Exit.isFailure(result)) {
      yield* emitEvent({
        type: "workflow.completed",
        workflowId: workflowDefinition.id,
        conclusion: "failure",
        timestamp: new Date().toISOString(),
      })
      yield* publishAttempt(options.onAttempt, attempt)
      return yield* Effect.failCause(result.cause)
    }

    yield* emitEvent({
      type: "workflow.completed",
      workflowId: workflowDefinition.id,
      conclusion: "success",
      timestamp: new Date().toISOString(),
    })
    yield* publishAttempt(options.onAttempt, attempt)

    return { attempt, plan, value: result.value }
  }).pipe(Effect.scoped, Effect.ensuring(Effect.sync(() => local?.dispose())))
})

export const run = <A>(workflowDefinition: Workflow<A>, options: RunOptions = {}) =>
  interpret(workflowDefinition, options.mode ?? "execute", options).pipe(
    Effect.tap(({ plan }) => Effect.flatMap(PrintsPlan, (prints) => options.output === "silent" || !prints
      ? Effect.void
      : Effect.sync(() => console.log(`\n${formatPlan(plan)}`)))),
  )

export const runPromise = <A>(workflowDefinition: Workflow<A>, options?: RunOptions) =>
  Effect.runPromise(run(workflowDefinition, options))

/**
 * For CI without an authored workflow: the package manager named by package.json's
 * `packageManager` field, else by a lockfile. An authored workflow names its own.
 */
export const packageManagerOf = (
  workspace: Pick<Workspace, "readFile" | "exists">,
): Effect.Effect<keyof typeof lockedInstall, unknown, Runtime | CurrentStep> => Effect.gen(function* () {
  const manifest = JSON.parse((yield* workspace.readFile("package.json")) ?? "{}") as {
    readonly packageManager?: string
    readonly devEngines?: { readonly packageManager?: { readonly name?: string } }
  }
  const declared = manifest.packageManager?.split("@")[0] ?? manifest.devEngines?.packageManager?.name
  if (declared === "npm" || declared === "pnpm" || declared === "yarn" || declared === "bun") return declared
  for (const [name, file] of [["npm", "package-lock.json"], ["pnpm", "pnpm-lock.yaml"], ["yarn", "yarn.lock"], ["bun", "bun.lock"], ["bun", "bun.lockb"]] as const)
    if (yield* workspace.exists(file)) return name
  return yield* Effect.fail(new WorkflowOperationError("Could not detect a JavaScript package manager from packageManager or a lockfile"))
}).pipe(Effect.provideService(OwnLookup, true))

/** On a host, the dependencies are installed before the check starts. `npm ci` would remove them all and install again. */
const installedByHost = (workspace: Workspace, manager: keyof typeof lockedInstall): boolean => {
  if (manager !== "npm") return installStands(workspace, lockedInstall[manager])
  const trace = givenVariable("EFFECT_CI_INSTALL_TRACE")
  return !!trace && existsSync(trace) // in a Worker, existsSync("") is true
}

/** This very install is the one the host ran, or kept from the image, in this folder: no command ran since, and no code
 * of a step wrote to what it read or removed what it made. So it isn't started. */
const installStands = (workspace: Workspace, command: string): boolean => {
  const mark = hostInstalled(), trace = givenVariable("EFFECT_CI_INSTALL_TRACE")
  const manager = lockfileManagers.find(name => lockedInstall[name] === command)
  if (!mark || !trace || !manager) return false
  try {
    const { ctimeMs } = statSync(mark)
    const { untraced, scripts } = JSON.parse(readFileSync(trace, "utf8")) as { readonly untraced?: string; readonly scripts: ReadonlyArray<{ readonly reads: ReadonlyArray<string> }> }
    // Such as Bun's: nobody knows which files it read.
    if (untraced || readFileSync(mark, "utf8") !== `${command}\n${workspace.cwd}\n${existsSync(join(workspace.cwd, "node_modules")) ? "node_modules\n" : ""}`) return false
    // Also one that wasn't there, such as an .npmrc. Git's own files and effect-ci's change with any check, and a folder with any file in it.
    const read = scripts.flatMap(({ reads }) => reads).filter(path => !/\/(\.git|\.effect-ci|node_modules)\//.test(path))
    const older = (path: string, folder: boolean) => {
      const found = statSync(path, { throwIfNoEntry: false })
      return !found || found.ctimeMs <= ctimeMs || !folder && found.isDirectory()
    }
    return older(join(workspace.cwd, "node_modules"), true)
      && ["package.json", ...lockfileNames[manager]].map(file => join(workspace.cwd, file)).concat([...new Set(read)]).every(file => older(file, false))
  } catch { return false }
}
const lockfileManagers = ["npm", "pnpm", "yarn", "bun"] as const
/** Without the helper beside a host's CLI. Under the host's trace that would quietly cost every reuse, so it says so. */
const lookHere = () => {
  const look = makeLook()
  let said = !Trace.tracedEnvironment()
  return (ask: Parameters<typeof look>[0]) => {
    if (!said) console.error(noHelper)
    said = true
    return look(ask)
  }
}
/** What a host's steps do to its checkout. `previous`: the attempt that stopped to ask. */
const hostFiles = (root: string, previous: WorkflowAttempt | undefined) => {
  const helper = givenVariable("EFFECT_CI_LOOK"), trace = givenVariable("EFFECT_CI_INSTALL_TRACE")
  return folderFiles({ root, look: helper && existsSync(join(helper, "ask")) ? askHelper(helper) : lookHere(),
    installed: () => {
      if (!trace || !existsSync(trace)) return []
      try {
        const { untraced, scripts } = JSON.parse(readFileSync(trace, "utf8")) as { readonly untraced?: string; readonly scripts: ReadonlyArray<{ readonly writes: ReadonlyArray<string> }> }
        return untraced ? undefined : [...new Set(scripts.flatMap(({ writes }) => writes).filter(path => path.startsWith(`${root}/`)).map(path => path.slice(root.length + 1)))]
      } catch { return undefined }
    },
    ...(previous ? { earlier: { record: previous.files, ran: new Set(previous.plan.nodes.filter(({ commands }) => commands.length > 0).map(({ id }) => id)) } } : {}) })
}
const hostInstalled = () => { const trace = givenVariable("EFFECT_CI_INSTALL_TRACE"); return trace && join(dirname(trace), hostInstallName) }

/** Only `npm ci` starts over each time, so only that one is skipped when nothing changed (trace.ts `startsOver`). */
const runInstall = (workspace: Workspace, install: string) => Effect.gen(function* () {
  if (install === lockedInstall.npm) return yield* workspace.exec(install)
  if ((yield* currentMode) === "execute") recordWhy(yield* CurrentStep, { reason: "always", name: "checks installed packages" })
  return yield* workspace.exec(install, { [uncached]: true })
})

/**
 * The install a ready workspace runs: the manager's locked install when the project has
 * a lockfile, else a plain install. No package.json: nothing to install.
 */
const installCommand = (workspace: Workspace): Effect.Effect<string | undefined, unknown, Runtime | CurrentStep> =>
  Effect.gen(function* () {
    if (!(yield* workspace.exists("package.json"))) return undefined
    const manager = yield* packageManagerOf(workspace).pipe(Effect.orElseSucceed(() => "npm" as const))
    if (installedByHost(workspace, manager)) return yield* Effect.as(noteHostInstall, undefined)
    for (const file of lockfileNames[manager]) {
      if (yield* workspace.exists(file)) return lockedInstall[manager]
    }
    return `${manager} install`
  }).pipe(Effect.provideService(OwnLookup, true))

/**
 * This run's checkout with its dependencies installed, as one step named `install`. It runs
 * once per run, however many steps yield it.
 */
export const workspace: Effect.Effect<Workspace, unknown, Runtime | CurrentStep> = step("install", function* () {
  const source = yield* Source
  const checkout = yield* source.checkout()
  const install = yield* installCommand(checkout)
  if (install) {
    return yield* runInstall(checkout, install)
  }
  return checkout
})

/** Each manager's install that fails instead of changing the lockfile. */
export const lockedInstall = {
  npm: "npm ci",
  pnpm: "pnpm install --frozen-lockfile",
  yarn: "yarn install --immutable",
  bun: "bun install --frozen-lockfile",
} as const

interface PackageManifest {
  readonly name?: string
  readonly scripts?: Readonly<Record<string, string>>
}
/** The names a manifest's type knows: an imported package.json's own scripts, or any name when it's read at run time. */
type ScriptName<M extends PackageManifest> = M extends { readonly scripts?: infer S } ? keyof NonNullable<S> & string : never
type ScriptSteps<Name extends string> = { readonly [Key in Name]: Effect.Effect<Workspace, unknown, Runtime | CurrentStep> }

/**
 * Turborepo as a host starts it: without `git` in reach. With it, Turborepo compares every tracked file of the repository
 * with Git's list, so any change would look like an input of it; without it, it looks into the packages only and hashes the same
 * files to the same names. Its tasks have Git: each is started by the package manager, which gets the real PATH back.
 *
 * One difference: a file that is tracked and also in .gitignore isn't in the hash. Harmless as long as a host's Container has
 * no Turborepo cache. Keep that cache between pushes, or use a remote cache on a host, and it is a wrong pass.
 */
const turboWithoutGit = (cwd: string): string => {
  const root = Trace.cacheRoot(cwd), folder = join(Trace.recordsDirectory(root), "turbo"), bin = join(cwd, "node_modules/turbo")
  const { bin: named } = JSON.parse(readFileSync(join(bin, "package.json"), "utf8")) as { readonly bin: string | Readonly<Record<string, string>> }
  const path = inheritedEnvironment().PATH ?? "", quote = (text: string) => `'${text.replaceAll("'", "'\\''")}'`
  const find = (name: string) => path.split(":").map(at => join(at, name)).find(at => existsSync(at))
  Trace.ensureStateDirectory(root)
  mkdirSync(folder, { recursive: true })
  for (const name of ["npm", "pnpm", "yarn", "bun"]) {
    const program = find(name)
    if (program) writeFileSync(join(folder, name), `#!/bin/sh\nPATH=${quote(path)}\nexport PATH\nexec ${quote(program)} "$@"\n`, { mode: 0o755 })
  }
  return `PATH=${quote(folder)} TURBO_TELEMETRY_DISABLED=1 ${quote(find("node") ?? process.execPath)} ${quote(join(bin, typeof named === "string" ? named : named.turbo!))}`
}

const turboRuns = new WeakMap<RuntimeShape, Deferred.Deferred<Workspace, unknown>>()
/**
 * What Turborepo is asked for, as it runs it: a step for each task of its own plan, and one `turbo run` for each of `asked`,
 * one after the other. Steps start, print and end as it says; reused is what its own cache had.
 * `scripts` runs the same as the package manager's scripts, for a project without a node_modules, such as Yarn's Plug'n'Play.
 */
const turboGraph = (prepared: Effect.Effect<Workspace, unknown, Runtime | CurrentStep>, asked: ReadonlyArray<ReadonlyArray<string>>, scripts: Effect.Effect<void, unknown, Runtime | CurrentStep>): Effect.Effect<Workspace, unknown, Runtime | CurrentStep> => Effect.gen(function* () {
  const runtime = yield* Runtime, workspace = yield* prepared, plans = runtime.mode === "plan"
  if (!existsSync(join(workspace.cwd, "node_modules/.bin/turbo"))) {
    if (!plans || existsSync(join(workspace.cwd, ".pnp.cjs"))) return yield* Effect.as(scripts, workspace)
    const shown = turboCommand(asked)
    // Only Turborepo knows its tasks: until then, the one command it is.
    yield* Effect.logWarning("Turborepo isn't installed here, so its tasks aren't in this plan. Install the project's dependencies to see them")
    yield* runStep<void>({ id: shown, options: {}, body: Effect.asVoid(Effect.flatMap(prepared, ready => ready.exec(shown, { [uncached]: true }))) })
    return workspace
  }
  const program = onHost() ? turboWithoutGit(workspace.cwd) : `PATH="$PWD/node_modules/.bin:$PATH" TURBO_TELEMETRY_DISABLED=1 turbo`
  const planned = async (turbo: string, flags: string) => (await promisify(execFile)("sh", ["-c", `${turbo} --dry=json${flags}`],
    { cwd: workspace.cwd, encoding: "utf8", maxBuffer: 256 * 1024 * 1024, env: inheritedEnvironment() })).stdout
  const said = (error: unknown) => scrubSecrets(stripVTControlCharacters(String((error as { readonly stderr?: string }).stderr ?? error)).trim())
  const began = Date.now()
  const runs = yield* Effect.forEach(asked, names => {
    const shown = turboCommand([names]), turbo = `${program}${shown.slice("turbo".length)}`
    return Effect.tryPromise({
      try: async () => {
        let goesOn = turboGoesOn
        const text = await planned(turbo, goesOn).catch((error: unknown) => { if (!said(error).includes("--continue")) throw error; return planned(turbo, goesOn = "") })
        return { plan: readTurboPlan(text), goesOn, shown, turbo }
      },
      catch: error => new WorkflowPlanError(`Turborepo can't plan \`${shown}\`:\n${said(error)}`),
    }).pipe(Effect.tap(({ plan }) => plan.length ? Effect.void : Effect.fail(new WorkflowPlanError(`No package has a script for \`${shown}\``))))
  }, { concurrency: "unbounded" })
  recordCall("ask Turborepo for its plan", began)
  // One that an earlier run has too is a step there: Turborepo finds what that made in its cache.
  const known = new Set<string>(), fresh = runs.map(({ plan }) => plan.filter(({ id }) => !known.has(id) && !!known.add(id))), count = known.size

  type Steps = ReadonlyMap<string, Effect.Effect<void, unknown, Runtime | CurrentStep>>
  /** One `turbo run`, after the steps of the one `before`: with its error, and the steps nothing in it waits for. Not started when that one failed (`stopped`). */
  const turboRun = (at: number, before: Steps, stopped: boolean): Effect.Effect<{ readonly last: Steps; readonly error?: unknown }, unknown, Runtime | CurrentStep> => Effect.gen(function* () {
    const { goesOn, shown, turbo } = runs[at]!, plan = fresh[at]!, inside = new Set(plan.map(({ id }) => id)), needed = new Set(plan.flatMap(({ dependencies }) => dependencies))
    const started = new Map(plan.map(({ id }) => [id, Deferred.makeUnsafe<number>()])), output = new Map<string, string>()
    const ended = yield* Deferred.make<{ readonly tasks: ReadonlyMap<string, TurboRan>; readonly failure?: Error }>()
    const steps: Steps = new Map(plan.map(task => [task.id, runStep<void>({ id: task.id, options: {}, body: Effect.gen(function* () {
      const { id, command, always } = task, own = task.dependencies.filter(other => inside.has(other)), needs = own.length ? own.map(other => steps.get(other)!) : before.size ? [...before.values()] : [prepared]
      const node = runtime.nodes.get(id)!, cwd = join(workspace.cwd, task.directory)
      node.shared = {}
      node.commands.push({ command, cwd })
      if (plans) return void (yield* Effect.forEach(needs, need => need, { concurrency: "unbounded", discard: true }))
      if (always) recordWhy(id, { reason: "always", name: "cache: false in turbo.json" })
      const began = yield* Effect.raceFirst(Deferred.await(started.get(id)!), Effect.as(Deferred.await(ended), undefined))
      if (began !== undefined) yield* runtime.shared.started(id, command, began)
      const { tasks, failure } = yield* Deferred.await(ended), ran = tasks.get(id)
      // They are over too: this only says what it needed.
      yield* Effect.forEach(needs, need => ran ? Effect.exit(need) : need, { concurrency: "unbounded", discard: true })
      const told = (result: CallTask["result"], from: number, to: number) => recordCall(`$ ${scrubSecrets(command)}`, from, to, id, undefined, { id, result, of: count })
      if (!ran) {
        told("not run", began ?? Date.now(), Date.now())
        return yield* Effect.fail(failure ?? new TaskStopped(id))
      }
      if (began === undefined && !ran.reused) yield* runtime.shared.started(id, command, ran.start)
      const text = output.get(id) ?? ""
      yield* runtime.shared.ended(id, { at: ran.end, reused: ran.reused, output: text })
      told(ran.exitCode !== 0 ? "failed" : ran.reused ? "reused" : "passed", ran.start, ran.end)
      if (ran.exitCode !== 0) {
        const { stdout, stderr, truncated } = boundedCommandOutput(text, "")
        return yield* Effect.fail(new CommandError(id, command, cwd, ran.exitCode, undefined, { stdout, stderr, truncated }))
      }
    }) })] as const))
    const last = plan.length ? new Map([...steps].filter(([id]) => !needed.has(id))) : before
    if (plans) {
      yield* Effect.forEach(steps.values(), step => step, { concurrency: "unbounded", discard: true })
      return { last }
    }

    const folder = join(workspace.cwd, ".turbo/runs"), summaries = () => existsSync(folder) ? readdirSync(folder).filter(name => name.endsWith(".json")) : []
    const lines = turboLines(plan.map(({ id }) => id), {
      started: id => Deferred.doneUnsafe(started.get(id)!, Effect.succeed(Date.now())),
      line: (id, text) => { output.set(id, `${output.get(id) ?? ""}${text}\n`); runtime.shared.output(id, text) },
    })
    const run = Effect.gen(function* () {
      if (stopped) return void (yield* Deferred.succeed(ended, { tasks: new Map<string, TurboRan>() }))
      const older = new Set(summaries())
      const exit = yield* Effect.exit(runtime.shared.run(workspace, `${turbo}${turboRunFlags}${goesOn}${runtime.force ? " --force" : ""}`, `${shown}${runtime.force ? " --force" : ""}`, lines.text))
      const rest = lines.rest(), made = summaries().filter(name => !older.has(name)), own = made.length > 1 ? made.filter(name => rest.includes(name)) : made
      const tasks = own.length === 1 ? quietly(() => readTurboSummary(readFileSync(join(folder, own[0]!), "utf8"))) : undefined
      // We asked for it, so it isn't left in the project.
      if (own.length === 1) rmSync(join(folder, own[0]!), { force: true })
      const failed = Exit.isFailure(exit), why = failed ? `\`${shown}\` failed` : "Turborepo wrote no summary of its run"
      const known = tasks && (!failed || [...tasks].some(([id, { exitCode }]) => inside.has(id) && exitCode !== 0))
      yield* Deferred.succeed(ended, { tasks: tasks ?? new Map<string, TurboRan>(), ...(known ? {} : { failure: new WorkflowOperationError(`${why}\n${scrubSecrets(stripVTControlCharacters(rest)).split("\n").slice(-20).join("\n")}`) }) })
    })
    const [, results] = yield* Effect.all([run, Effect.forEach(steps.values(), Effect.exit, { concurrency: "unbounded" })], { concurrency: "unbounded" })
    // What failed itself says it. One that was stopped, or that waited for that one, has nothing to add.
    const errors = [...steps.keys()].flatMap((id, at) => { const result = results[at]!; return Exit.isFailure(result) ? [{ error: Cause.squash(result.cause), own: runtime.nodes.get(id)?.status === "failed" }] : [] })
    if (errors.length) return { last, error: failedTogether((errors.some(({ own }) => own) ? errors.filter(({ own }) => own) : errors).map(({ error }) => error)) }
    const { failure } = yield* Deferred.await(ended)
    return { last, ...(failure ? { error: failure } : {}) }
  })

  let before: Steps = new Map(), failure: { readonly error: unknown } | undefined
  // Turborepo orders its own tasks.
  for (const at of runs.keys()) {
    const { last, error } = yield* turboRun(at, before, failure !== undefined).pipe(Effect.provideService(FolderTurns, undefined))
    before = last
    if (error !== undefined) failure ??= { error }
  }
  return failure ? yield* Effect.fail(failure.error) : workspace
})

/** Expose package scripts and discovered Vite+ tasks as explicitly selectable actions. */
export const fromPackageJson = <M extends PackageManifest, Task extends string = never>(manifest: M, options: {
  readonly tasks?: ReadonlyArray<Task>
  /** Local Vite+ prerequisites. Vite+ executes them, except those of `dependencySteps`: a plan only describes them. */
  readonly taskDependencies?: Readonly<Record<string, ReadonlyArray<string>>>
  /** The Vite+ tasks whose prerequisites are all in `taskDependencies`: each runs as a step of its own first. */
  readonly dependencySteps?: ReadonlyArray<string>
  /** The scripts that start with other steps, which run as those (see `scriptChains`). */
  readonly chains?: Readonly<Record<string, ScriptChain>>
  /** The names Turborepo runs, and those of them this run or plan was asked for: one `turbo run` does them all.
   * `whole`: a host's plan. That run is one check there, on one machine, and its tasks are known once it is installed. */
  readonly turbo?: { readonly goals: TurboGoals; readonly asked: ReadonlyArray<string>; readonly whole?: boolean }
} = {}) => {
  const tasks = new Set<string>(options.tasks)
  const scripts = Object.keys(manifest.scripts ?? {})
  const duplicate = scripts.find(name => tasks.has(name))
  if (duplicate) throw new Error(`Task ${duplicate} is defined in both package.json and Vite+ run.tasks`)
  const goals = options.turbo?.goals ?? {}
  const names = [...new Set([...scripts, ...tasks, ...Object.keys(goals)])]
  if (names.length === 0) {
    throw new Error("Zero-config CI found no package.json scripts or Vite+ run.tasks")
  }

  const visited = new Set<string>()
  const visiting = new Set<string>()
  const validateDependencies = (name: string): void => {
    if (visiting.has(name)) throw new Error(`Circular Vite+ task dependency: ${name}`)
    if (visited.has(name)) return
    if (!names.includes(name)) throw new Error(`Unknown Vite+ task dependency: ${name}`)
    visiting.add(name)
    for (const dependency of options.taskDependencies?.[name] ?? []) validateDependencies(dependency)
    visiting.delete(name)
    visited.add(name)
  }
  for (const name of names) validateDependencies(name)

  const privateName = (name: string): string => names.includes(name) ? privateName(`$${name}`) : name
  const checkout = step(privateName("checkout"), function* () {
    const source = yield* Source
    return yield* source.checkout()
  })
  /** npm runs the scripts of a project with nothing to install that names no manager. */
  const managerOf = (workspace: Workspace) => Effect.gen(function* () {
    const manager = packageManagerOf(workspace)
    return yield* (yield* installsNothing(workspace)) ? manager.pipe(Effect.orElseSucceed(() => "npm" as const)) : manager
  })
  const install = step(privateName("install"), function* () {
    const workspace = yield* checkout
    if (yield* installsNothing(workspace)) return workspace
    const manager = yield* packageManagerOf(workspace)
    if (!installedByHost(workspace, manager)) return yield* runInstall(workspace, lockedInstall[manager])
    yield* noteHostInstall
    return workspace
  })
  ownInstalls.add(stepDefinitions.get(install)!.definition)
  const wanted = (options.turbo?.asked ?? []).filter(name => Object.hasOwn(goals, name)), runs = turboRunsFor(goals, wanted)
  const graph = turboGraph(install, runs, Effect.suspend(() => Effect.forEach(wanted, name => asScripts.get(name) ??
    Effect.fail(new WorkflowOperationError(`The install made no node_modules/.bin/turbo, which \`${turboCommand(goals[name]!)}\` needs`)), { concurrency: "unbounded", discard: true })))
  // Several of these names are one run: whoever comes first starts it.
  const together = Effect.gen(function* () {
    const runtime = yield* Runtime, running = turboRuns.get(runtime)
    if (running) return yield* Deferred.await(running)
    const done = yield* Deferred.make<Workspace, unknown>()
    turboRuns.set(runtime, done)
    return yield* graph.pipe(Effect.onExit(exit => Deferred.done(done, exit)))
  })
  const whole = options.turbo?.whole && runs.length ? step(turboCommand(runs), function* () {
    return yield* (yield* install).exec(turboCommand(runs), { [uncached]: true })
  }) : undefined
  // What `ci run` is asked for to run it.
  if (whole) exportNames.set(stepDefinitions.get(whole)!.definition, wanted.join(" "))
  const turbo = whole ?? together
  // Each script is reused like any step: skipped when it wrote nothing, its outputs restored
  // from the Vite+ cache when it wrote files.
  const ownStep = (name: string) => step(name, function* () {
    const dependencies = options.taskDependencies?.[name] ?? [], dependenciesRun = dependencies.length > 0 && !!options.dependencySteps?.includes(name)
    if (dependenciesRun || (yield* currentMode) === "plan") {
      yield* Effect.forEach(dependencies, (dependency) => steps[dependency]!,
        { concurrency: "unbounded", discard: true })
    }
    const workspace = yield* install, chain = options.chains?.[name]
    if (chain && workspace.kind === "local" && chain.manager === (yield* managerOf(workspace))) {
      // Reused only when the whole script would do the same, so before any of it starts: what the first ones read and
      // made is this step's too.
      const replay = yield* ownReplay
      if (replay) replay.whole = true
      yield* gateReplay
      for (const first of chain.first) yield* steps[first]!
      if (!chain.rest) return workspace
      if ((yield* currentMode) === "plan") return yield* workspace.exec(chain.rest)
      const root = Trace.cacheRoot(workspace.cwd), { command, file, text } = restCommand(Trace.recordsDirectory(root), name, chain)
      if (!existsSync(file)) {
        Trace.ensureStateDirectory(root)
        writeFileSync(`${file}.${process.pid}`, text, { mode: 0o755 })
        renameSync(`${file}.${process.pid}`, file)
      }
      return yield* workspace.exec(command, { [displayedCommand]: chain.rest })
    }
    // Only Vite+ runs tasks; workspace.exec caches scripts on its own, through Vite+ where it can.
    return yield* tasks.has(name) ? vitePlusRun(workspace, name, true, undefined, dependenciesRun)
      : workspace.exec(`${yield* managerOf(workspace)} run ${name}`)
  })
  const steps: Record<string, Effect.Effect<Workspace, unknown, Runtime | CurrentStep>> = Object.fromEntries(names.map(name => [name, Object.hasOwn(goals, name) ? turbo : ownStep(name)]))
  /** Those that are scripts, for a project whose Turborepo can't be asked. */
  const asScripts = new Map(wanted.filter(name => scripts.includes(name)).map(name => [name, ownStep(name)]))

  return {
    requiresTarget: true,
    /** One step for each name. Another name throws: `ci run` checks no types, and `undefined` says nothing. */
    steps: new Proxy(Object.fromEntries(names.map(name => [name, Object.hasOwn(goals, name)
      // No step of its own: its tasks are.
      ? workflow(`${manifest.name ?? "ci"}/${name}`, () => steps[name]!) as never : steps[name]!])), {
      get: (known, name) => {
        // JavaScript itself looks for these two on any object.
        if (typeof name === "string" && !(name in known) && name !== "then" && name !== "toJSON")
          throw new WorkflowPlanError(`package.json has no script "${name}". It has: ${names.join(", ")}`)
        return Reflect.get(known, name)
      },
    }) as ScriptSteps<ScriptName<M> | Task>,
    /** Shared preparation for trusted runner-added checks; not a CLI target. */
    checkout,
    workflow: workflow(manifest.name ?? "ci", function* () {
      if ((yield* currentMode) === "execute") return yield* Effect.fail(
        new WorkflowOperationError("Auto-discovered projects require an explicit step; choose from the discovered steps"),
      )
      // Package scripts are independent goals.
      const workspaces = yield* Effect.forEach(names, (name) => steps[name]!, { concurrency: "unbounded" })
      return workspaces.at(-1)
    }),
  }
}
