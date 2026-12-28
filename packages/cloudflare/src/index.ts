import { approvalHoldMs } from "./approval-hold.ts"
import { instanceSize, meteredContainer, type ContainerInstance, type ContainerUsage } from "./container-meter.ts"
export type { ContainerInstance }
import * as CI from "@effect-ci/ci"
import * as CIInternal from "@effect-ci/ci/internal"
import { broughtPath } from "@effect-ci/ci/kept-build"
import { workspaceFanout as workspaceFanoutOf } from "./workspace-fanout.ts"
import { createHash } from "node:crypto"
import { gitSourceChangesCommand, parseGitSourceChanges } from "@effect-ci/ci/source-changes"
import { readOutputManifest, type OutputManifest } from "./output-manifest.ts"
import type { RunnerWorkspaceResult } from "./runner-step-result.ts"
import {
  DurableObject,
  WorkerEntrypoint,
  WorkflowEntrypoint,
  type WorkflowEvent,
  type WorkflowStep,
} from "cloudflare:workers"
import * as Effect from "effect/Effect"
import * as Redacted from "effect/Redacted"
import { bakedNodeModulesCheck, bakedNodeModulesMarker, cleanCheckoutCommand, imageInstallName, restoredBaseline, useImageInstall } from "./source-checkout.ts"
import { containerShell } from "./container-shell.ts"
import { machineFacts, machineScript, type MachineSource } from "./machine-facts.ts"
import { execLine, hostInstall, setupSpans, shownLine, shownScript, type TimedSpan } from "./setup-times.ts"
import { span, SpanLog } from "./spans.ts"
export { span, SpanLog, spanSteps, type SpanAttributes } from "./spans.ts"
export type { TimedSpan, Where } from "./setup-times.ts"
import { awaitCapturedCommand, callsFile, capturedCommand, readCapturedCommand } from "./captured-command.ts"
import { makeHostAttemptHandler, type HostAttemptHandler } from "./host-attempt.ts"
export { makeHostAttemptHandler, type HostAttemptHandler, type HostAttemptContext } from "./host-attempt.ts"
import { makeCommandStepExecutor } from "./command-step.ts"
import { executeRecordedCommandStep } from "./recorded-command-step.ts"
import { commandFailure, nativeCommandError } from "./command-error.ts"
import { cacheIdentity } from "./cache-identity.ts"
import { taskCacheProgram } from "@effect-ci/ci/task-cache"
import { makeActionExecutor } from "./action-step.ts"
import { scheduledParameters, type WorkflowSchedule } from "./schedule.ts"
import type { SourceFile } from "./artifacts-source.ts"
import { withWobsLogging } from "./wobs-logger.ts"
import { authenticatedGitFailure, checkoutRepositoryPath, gitCheckoutHost, gitCheckoutRequest, prefetchCheckout, checkoutBaseline, type GitPackCache } from "./git-checkout-proxy.ts"
import type { SharedTasks } from "./shared-tasks.ts"
import { recordStoredResult, runSuperseded, sealedVariables, type Because, type BranchEvent, type KeepsFiles, type SupersedeOptions, type SupersedeRun } from "./branch-supersede.ts"
import { checkEventType, checkLaunchId, beforeOutput, checkOutcome, type BeforeRan, type CheckLaunch, type CheckOutcome, type CommandRan } from "./check-launch.ts"
export type { CommandRan } from "./check-launch.ts"
export { BranchCoordinator } from "./branch-coordinator.ts"
export { GitPackStore } from "./git-pack-store.ts"
import type { GitPackStore } from "./git-pack-store.ts"
export { StepGroup, stepCoordinator } from "./step-group.ts"
export {
  BranchState, approvedResult, artifactsChanges, artifactsTree, branchCoordinator, branchSupersede, queueCoordinator, checkReadsOf, attemptEnds, reusedResult, runSuperseded, supersededExitCode, alwaysCheckMarker, untracedCheckMarker, sealedVariables, variableSeal,
  type Because, type ReusedCheck, type BranchCoordinatorApi, type BranchEvent as BranchCoordinatorEvent, type CheckAttempt, type CheckReads, type CheckResult, type SupersedeOptions, type SupersededCommand,
} from "./branch-supersede.ts"

class RunnerOperationError extends Error {
  readonly _tag = "RunnerOperationError"
  static from(cause: unknown): RunnerOperationError {
    return new RunnerOperationError(cause instanceof Error ? cause.message : String(cause), { cause })
  }
}
export { wobsLoggerLayer, withWobsLogging } from "./wobs-logger.ts"
export { SourceRevisions, readDurableSource } from "./durable-source.ts"

const decoder = new TextDecoder()
const defaultImage = "cloudflare/debian-trixie"
/** The provisioned slot's decline reason when the image itself holds the setup's tools. */
const provisionedByImage = "image provides the setup"
/** A setup this fast installed nothing: the image is already provisioned. */
const provisionedByImageMs = 3_000
/** How soon a Container that should have stopped is stopped again; twice as long after each try. */
const stopRetryMs = 10_000
/** How long a Container may stay after its run to store Vite+'s results. */
const fillLimitMs = 3 * 60_000
/** After this many tries (~10 minutes) its Object gives up and sleeps. Cloudflare then stops the
 * Container itself: one with no inactivity timeout goes shortly after its Object does. */
const stopTries = 7
/** How long one try waits for a start, and then for the destroy. */
const stopTimeoutMs = 60_000
const within = async <A>(work: Promise<A>, ms: number): Promise<A> => {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`No answer in ${ms} ms`)), ms) })
  try { return await Promise.race([work, late]) } finally { clearTimeout(timer) }
}
const defaultTargetDirectory = "/workspace/repository"
const liveRevisionLost = "This workspace revision was never snapshotted and has since changed or stopped. Rerun the workflow, or set workspaceSnapshots: \"every-action\" for workflows that fork a workspace after another action changed it"
/** A check's own checkout: the run's checkout revision it stands for, and what to check out. */
type ForkCheckout = [revisionId: string, repository: string, revision: string, targetDirectory?: string,
  options?: WorkspaceContainerOptions, token?: string]
/** The commit as a check checks it out: in the check's own Container, from the run's image. The run
 * has no checkout, so no Container, of its own; every check that uses this workspace is a fork. */
export const runCheckout = (workspaceId: string, revision: string, cwd = defaultTargetDirectory): CI.Workspace =>
  CI.Workspace.remote(workspaceId, cwd, { provider: "cloudflare-container",
    value: { id: `${runCheckoutId}${revision}`, name: "checkout", size: 0, checkout: true } satisfies ContainerSnapshotValue })
const runCheckoutId = "live:checkout:"
const isLive = (revision?: { readonly id: string }) => revision?.id.startsWith("live:") === true
const forkCheckoutLost = "This fork's checkout is gone: its container stopped. Rerun the workflow"
// Dependency and toolchain inputs. A prepared environment is saved again only when these change.
const environmentFiles = /(^|\/)(pnpm-lock\.yaml|pnpm-workspace\.yaml|package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|bun\.lockb?|deno\.lock|Cargo\.lock|go\.sum|uv\.lock|poetry\.lock|Pipfile\.lock|Gemfile\.lock|composer\.lock|mise\.toml|\.tool-versions|\.nvmrc|\.node-version)$/
const heldReason = "Its run never came back with an answer"
/** The run came back: its Container isn't stopped for waiting too long any more. */
const unheld = async (storage: DurableObjectStorage): Promise<void> => {
  if ((await storage.get<{ readonly reason: string }>("stopBy"))?.reason === heldReason) await storage.delete("stopBy")
}
const uncheckpointedContainerLost = "Workspace has uncheckpointed changes but its container stopped; inspect the failed action, never restore an ancestor or rerun its commands automatically"

export interface ContainerExecutionResult {
  readonly exitCode: number
  readonly stderr: string
  readonly stdout: string
  /** Exit 137, and the kernel says it killed a process of this Container for want of memory. */
  readonly outOfMemory?: true
}

export interface ContainerSnapshotValue {
  readonly id: string
  readonly name?: string
  readonly size: number
  /** A live revision that is the run's checkout, unchanged: a fork starts a
   * fresh Container from the run's image and checks the commit out itself,
   * instead of restoring a snapshot of it. */
  readonly checkout?: true
}

/** The WorkspaceContainer instance that records the host's snapshots. */
export const snapshotLedgerName = "snapshots:v1"
const snapshotKeepMs = 24 * 60 * 60 * 1000
const snapshotSweepBatchMs = 60_000
const snapshotRetryMs = 10 * 60_000
interface LedgerEntry { readonly at: number; readonly keepMs: number }

const snapshotValue = (snapshot: ContainerSnapshotValue): ContainerSnapshotValue => ({
  id: snapshot.id,
  ...(snapshot.name ? { name: snapshot.name } : {}),
  size: snapshot.size,
})

interface WorkspaceCommit {
  readonly stepId: string
  readonly cwd: string
  readonly revision?: ContainerSnapshotValue
  readonly options?: WorkspaceContainerOptions
}

interface CommittedWorkspace {
  readonly snapshot: ContainerSnapshotValue
  readonly stepId: string
  readonly cwd: string
  readonly revisionId?: string
}

// Never serialize process environments into the recorded command identity.
type RecordedCommandArgs = [command: string, cwd: string, stepId: string,
  revision?: ContainerSnapshotValue | undefined, paths?: ReadonlyArray<string> | undefined,
  root?: string | undefined, options?: WorkspaceContainerOptions | undefined]
interface RecordedCommand {
  readonly digest: string
  readonly directory: string
  readonly started?: boolean
  readonly failed?: boolean
  readonly result?: ContainerExecutionResult
}
export type RecordedCommandResult = { readonly state: "pending" } |
  { readonly state: "complete"; readonly result: ContainerExecutionResult }

interface WorkspaceContainerStub {
  readonly taskCachePaths: (cwd: string, root?: string, options?: WorkspaceContainerOptions) => Promise<ReadonlyArray<string>>
  readonly launchRecordedCommand: (id: string, args: RecordedCommandArgs, bindings?: Record<string, string>) => Promise<boolean>
  readonly recordedCommandResult: (id: string, args: RecordedCommandArgs) => Promise<RecordedCommandResult>
  readonly launchCheck: (launch: CheckLaunch, revision?: ContainerSnapshotValue, cachePaths?: ReadonlyArray<string>,
    options?: WorkspaceContainerOptions, environment?: Record<string, string>, bindings?: Record<string, string>) => Promise<ReadonlyArray<TimedSpan>>
  readonly inspectOutput: (snapshot: ContainerSnapshotValue, cwd: string, patterns: ReadonlyArray<string>, options?: WorkspaceContainerOptions) => Promise<OutputManifest>
  readonly sourceChanges: (comparison: CI.SourceComparison, cwd: string, options?: WorkspaceContainerOptions) => Promise<CI.SourceChanges>
  readonly getImageIdentity: (options?: WorkspaceContainerOptions) => Promise<string | undefined>
  readonly getCachedSnapshot: (
    key: string,
  ) => Promise<ContainerSnapshotValue | undefined>
  readonly putCachedSnapshot: (
    key: string,
    snapshot: ContainerSnapshotValue,
  ) => Promise<void>
  readonly checkout: (
    repository: string,
    revision: string,
    targetDirectory: string,
    options?: WorkspaceContainerOptions,
    token?: string,
    cachePaths?: ReadonlyArray<string>,
  ) => Promise<ReadonlyArray<TimedSpan>>
  readonly checkpoint: (
    name: string,
    release?: boolean,
    commit?: WorkspaceCommit,
  ) => Promise<ContainerSnapshotValue>
  readonly execute: (
    command: string,
    cwd: string,
    stepId: string,
    revision?: ContainerSnapshotValue,
    cachePaths?: ReadonlyArray<string>,
    cacheRoot?: string,
    options?: WorkspaceContainerOptions,
    processEnvironment?: Record<string, string>,
    bindings?: Record<string, string>,
  ) => Promise<ContainerExecutionResult>
  readonly exists: (
    path: string,
    cwd: string,
    stepId: string,
    revision?: ContainerSnapshotValue,
    options?: WorkspaceContainerOptions,
  ) => Promise<boolean>
  readonly readFile: (
    path: string,
    cwd: string,
    stepId: string,
    revision?: ContainerSnapshotValue,
    options?: WorkspaceContainerOptions,
  ) => Promise<string | undefined>
  readonly restore: (
    snapshot: ContainerSnapshotValue,
    options?: WorkspaceContainerOptions,
  ) => Promise<void>
  readonly claimLineage: (stepId: string, revisionId: string) => Promise<boolean>
  readonly commitLive: (name: string, commit: WorkspaceCommit) => Promise<ContainerSnapshotValue>
  readonly realizeLive: (revisionId: string) => Promise<ContainerSnapshotValue>
  readonly hasForkCheckout: (...fork: ForkCheckout) => Promise<boolean>
  readonly checkoutFork: (...fork: ForkCheckout) => Promise<void>
  readonly checkoutAhead: (...fork: ForkCheckout) => Promise<void>
  readonly stopAhead: (reason: string) => Promise<void>
  readonly wake: () => Promise<void>
  readonly startFork: (revisionId: string, repository: string, revision: string, options?: WorkspaceContainerOptions) => Promise<void>
  readonly startAhead: (revisionId: string, repository: string, revision: string, options: WorkspaceContainerOptions, keepMs: number) => Promise<void>
  readonly environmentFingerprint: (cwd: string, options?: WorkspaceContainerOptions) => Promise<string>
  readonly getCachedFingerprint: () => Promise<string | undefined>
  readonly putCachedFingerprint: (fingerprint: string) => Promise<void>
  readonly interrupt: (reason: string) => Promise<void>
}

/** A Container's size: a named instance type, or vCPU, memory and disk of its own (durable_object
 * scheduling only). https://developers.cloudflare.com/durable-objects/api/container/ */
/** `instance` with the memory a step asked for (`CI.container`), its vCPU and disk kept. */
export const withMemory = (instance: ContainerInstance, memoryMib: number): ContainerInstance => {
  const { vcpu, diskMb } = instanceSize(instance)
  return { vcpu, memoryMib, diskMb }
}

/** Memory a Container of this size has, in MiB. */
export const instanceMemoryMib = (instance: ContainerInstance): number =>
  instanceSize(instance).memoryMib

// Match public GitHub Linux runner CPU capacity for fresh and restored workspaces.
const defaultInstance: ContainerInstance = "standard-4"

export interface WorkspaceContainerOptions {
  readonly entrypoint?: ReadonlyArray<string>
  readonly image?: string
  /** Started when `image` can't be (deleted, or not prepared): a project's dependency image is only a shortcut. */
  readonly fallbackImage?: string
  readonly instance?: ContainerInstance
  /** Command that must succeed before a newly started or restored container is usable. */
  readonly readyCommand?: string
  /** Trusted hosts may avoid project-writable login startup files. Default
   * remains the existing login shell for other runners. */
  readonly loginShell?: boolean
  /** User every workspace command runs as (`ContainerExecOptions.user`). Default: the image's user. */
  readonly user?: string
  /** Trusted host provisioning, run as the image's user on each fresh image
   * start (not on snapshot restores, which already carry its result), before
   * `readyCommand`. Lets a host use a Cloudflare-managed image with no build. */
  readonly setupCommand?: string
  /** Trusted host command run as root after every start, fresh or restored
   * from a snapshot, before `readyCommand`. For daemons: processes do not
   * survive a workspace snapshot. */
  readonly startCommand?: string
}

interface WorkspaceContainerEnvironment {}

/** Host-only routing capability. No token or credentials are passed into the VM. */
export class GitCheckoutOutbound extends WorkerEntrypoint<unknown, { workspaceId: string; capability: string }> {
  override fetch(request: Request): Promise<Response> {
    const namespace = (this.ctx.exports as unknown as { WorkspaceContainer: DurableObjectNamespace<WorkspaceContainer> }).WorkspaceContainer
    return namespace.get(namespace.idFromString(this.ctx.props.workspaceId)).gitCheckoutFetch(request, this.ctx.props.capability)
  }
}

/** A launch this Object took (check-launch:<id>): its outcome until it is sent to its run. */
interface LaunchRecord {
  readonly started?: number
  readonly instance: string
  readonly stepId?: string
  readonly finished?: number
  readonly outcome?: CheckOutcome
  /** Its command's own result, before the Object reads what the command read (branch-supersede.ts). */
  readonly result?: CheckOutcome
  readonly notified?: true
  /** Where its command writes its result (captured-command.ts): a next incarnation of this
   * Object (a deploy) reads it there while the Container runs on. */
  readonly capture?: string
  /** Whether its command ever started: written just before it does. Undefined: from before this was recorded. */
  readonly begun?: boolean
  /** What ran before its command, once that passed. */
  readonly before?: BeforeRan
  /** Its check on the branch, whose record has no result yet (recordStoredResult), and the host's description of the run.
   * `ships`: an older commit's may run after it, and must see that it passed. */
  readonly attempt?: { readonly id: string; readonly context: unknown; readonly ships: boolean }
}

/** How many times a check launches before a lost result fails its run: a fault three times in a row
 * is no blip (a Container out of memory loses every attempt). */
export const platformAttempts = 3

/** How long a check's Container runs on without its Object. Cloudflare resets an Object (a deploy, its memory or
 * CPU limit) and stops the Container some 20-45 s later, but only the next heartbeat brings the Object back
 * (launchHeartbeat). Three of them; an Object that is there stops its Container itself. */
export const containerOutlivesObjectMs = 180_000

/** Whether the kernel killed a process of this Container for want of memory, by its own count. */
const ranOutOfMemory = async (container: () => Container): Promise<{ readonly outOfMemory?: true }> => {
  try {
    if (!container().running) return {}
    const { stdout } = await (await container().exec(["/bin/sh", "-c", "cat /sys/fs/cgroup/memory.events 2>/dev/null || cat /proc/vmstat"])).output()
    return /^oom_kill [1-9]/m.test(decoder.decode(stdout)) ? { outOfMemory: true } : {}
  } catch { return {} }
}

const lostResult = "Container command result unavailable"
const objectReset = "Cloudflare restarted the host while it ran, and its Container was gone: that is not your code"
const neverBegan = "The host failed before it started: that is not your code"
const hostFailed = "The host lost its result: that is not your code"
const containerStopped = "Its Container stopped while it ran, and Cloudflare gives no reason"

/** A launch without a result. */
const withoutResult = (record: LaunchRecord | undefined, reason: string) => record?.begun === false
  ? { error: lostResult, reason: neverBegan, neverStarted: true as const } : { error: lostResult, reason }

/** What builds wrote, in the host's `bucket`. The host itself reads the bytes from the Container, and knows them again by their hash. */
const keepsFiles = (bucket: R2Bucket, container: () => Container, cwd: string, ready: () => Promise<unknown>, keeping: (stored: Promise<void>) => void): KeepsFiles => {
  const hashed = () => {
    const hash = createHash("sha256")
    let size = 0
    return { hash, seen: () => size, through: new TransformStream<Uint8Array, Uint8Array>({ transform: (bytes, out) => { size += bytes.length; hash.update(bytes); out.enqueue(bytes) } }) }
  }
  return {
    keep: (path, size, record) => keeping((async () => {
      const key = `builds/${crypto.randomUUID()}`, { hash, through, seen } = hashed(), { readable, writable } = new FixedLengthStream(size)
      // Held until it ended: a process nobody refers to is cleaned up, and its output with it, halfway through (2026-12-24).
      const cat = await container().exec(["cat", "--", path], { cwd })
      const stored = Promise.all([bucket.put(key, readable), cat.stdout!.pipeThrough(through).pipeTo(writable)])
      await stored.catch((error: unknown) => { throw new Error(`${seen()} of ${size} bytes came: ${String(error)}`) })
      if (await cat.exitCode !== 0) throw new Error("cat failed")
      await record({ key, size, hash: hash.digest("hex") })
    })().catch(async error => {
      console.warn("[kept-build] not kept", String(error))
      await record({ no: "the build before it couldn't be stored" }).catch(() => undefined)
    })),
    bring: async ({ key, hash }) => {
      const stored = await bucket.get(key)
      if (!stored) return false
      await ready()
      const seen = hashed(), run = await container().exec(["/bin/sh", "-c", 'cat > "$1"', "sh", broughtPath], { stdin: stored.body.pipeThrough(seen.through) })
      return (await run.output()).exitCode === 0 && seen.hash.digest("hex") === hash
    },
  }
}

export class WorkspaceContainer extends DurableObject<WorkspaceContainerEnvironment> {
  private recording: { key: string; digest: string; directory: string } | undefined
  /** The capture directory of the launched check whose command runs next (launchCheck). */
  private checkCapture: { readonly directory: string; readonly begins: () => Promise<void>; readonly around: SpanLog; readonly calls: (calls: ReadonlyArray<TimedSpan>) => void } | undefined

  /** Host enrollment only. The first prototype supports trusted command-only
   * compute, without cache restoration or post-command effects. */
  protected supportsRecordedCommand(_args: RecordedCommandArgs): boolean { return false }

  private async commandRecordKey(id: string, args: RecordedCommandArgs) {
    if (!id || id.length > 512 || /[\x00-\x1f]/.test(id)) throw Error("Invalid command execution identity")
    const digest = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(args)))),
      byte => byte.toString(16).padStart(2, "0")).join("")
    return { key: `command-result:${id}`, digest }
  }

  /** Launch at most once. A committed launch marker is NEVER permission to
   * launch again, including when launch acknowledgement or this DO is lost. */
  async launchRecordedCommand(id: string, args: RecordedCommandArgs, bindings?: Record<string, string>): Promise<boolean> {
    if (!this.supportsRecordedCommand(args) || (args[4]?.length ?? 0) > 0) return false
    const { key, digest } = await this.commandRecordKey(id, args)
    let launch = false
    const descriptor = await this.ctx.blockConcurrencyWhile(async () => {
      const previous = await this.ctx.storage.get<RecordedCommand>(key)
      if (previous) {
        if (previous.digest !== digest) throw Error("Command execution identity does not match its original inputs")
        return previous
      }
      if (this.recording) throw Error("Another recorded command is still active")
      const value = { digest, directory: `/tmp/effect-ci-command-${crypto.randomUUID()}` }
      await this.ctx.storage.put(key, value)
      launch = true
      return value
    })
    if (launch) {
      this.recording = { key, ...descriptor }
      const [command, cwd, stepId, revision, paths, root, options] = args
      const work = this.execute(command, cwd, stepId, revision, paths, root, options, undefined, bindings).then(async result => {
        await this.ctx.storage.put(key, { ...descriptor, result })
        // The durable result survives cleanup and a replacement DO. A cleanup
        // failure cannot authorize replay or erase the completed command.
        try { await (await this.container().exec(["rm", "-r", "--", descriptor.directory])).output() } catch { /* VM finalization also removes it */ }
      }).catch(async () => {
        try {
          const retained = await this.ctx.storage.get<RecordedCommand>(key)
          if (retained && !retained.result) await this.ctx.storage.put(key, { ...retained, failed: true })
        } catch { /* a replacement DO can still read the original durable marker */ }
        console.warn("Recorded command completion unavailable; read-only reconciliation required")
      })
        .finally(() => { this.recording = undefined })
      this.ctx.waitUntil(work)
    }
    return true
  }

  /** Fresh stubs only read this exact identity, never materialize/start/restore
   * the workspace or run its command again. A missing record stays unknown. */
  async recordedCommandResult(id: string, args: RecordedCommandArgs): Promise<RecordedCommandResult> {
    const { key, digest } = await this.commandRecordKey(id, args)
    const descriptor = await this.ctx.storage.get<RecordedCommand>(key)
    if (!descriptor || descriptor.digest !== digest) throw Error("Command execution identity is unavailable or does not match")
    if (descriptor.result) return { state: "complete", result: descriptor.result }
    if (!descriptor.started) {
      if (descriptor.failed) throw Error("Recorded command preparation failed; execution outcome unavailable")
      return { state: "pending" }
    }
    const output = await readCapturedCommand({ directory: descriptor.directory,
      running: () => this.container().running, exec: argv => this.container().exec([...argv]) })
    if (!output) {
      if (descriptor.failed) throw Error("Recorded command result is unavailable")
      return { state: "pending" }
    }
    const result = { exitCode: output.exitCode, stdout: decoder.decode(output.stdout), stderr: decoder.decode(output.stderr) }
    await this.ctx.storage.put(key, { ...descriptor, result })
    return { state: "complete", result }
  }
  /** The branch's supersession for a check launched with `supersede` (check-launch.ts), from the
   * host's run description. Default: none, so the check runs as is. */
  protected async checkSupersede(_context: unknown, _calls?: SpanLog): Promise<SupersedeOptions | undefined> { return undefined }

  /** Sends a launched command's outcome to its run (`instance.sendEvent`). A host that launches
   * checks binds its Workflow here. */
  protected async notifyRun(_instance: string, _type: string, _payload: CheckOutcome): Promise<void> {
    throw new Error("This host has no Workflow to send check results to")
  }

  /** Whether a run surely ended. Default: nobody can tell, so its commands run on. */
  protected async runOver(_instance: string): Promise<boolean> { return false }

  /** Frees a check's place among the host's Containers, for a run that no longer can. Default: there is no cap. */
  protected async freeSlot(_instance: string, _stepId: string): Promise<void> {}

  private readonly branchListeners = new Set<(event: BranchEvent) => void>()

  /** The branch's coordinator pushes its events here while a check listens (push-driven supersession).
   * Whether a check still listens: the coordinator drops a watcher that no longer does. */
  async branchEvent(event: BranchEvent): Promise<boolean> {
    for (const listener of this.branchListeners) listener(event)
    return this.branchListeners.size > 0
  }

  /** A new incarnation of this Object (a deploy, a reset) lost the last one's running commands and
   * their reports: each launch it took and never reported is reported now, lost when it never
   * finished. Its run fails now, not at its step's timeout (models/events.tla.ts). */
  protected async resumeLaunches(): Promise<void> {
    const containerRunning = () => { try { return this.container().running } catch { return false } }
    const { lost, running } = await this.ctx.blockConcurrencyWhile(async () => {
      const lost: Array<{ key: string; instance: string; outcome: CheckOutcome }> = []
      const running: Array<{ key: string; record: LaunchRecord }> = []
      for (const [key, record] of await this.ctx.storage.list<LaunchRecord>({ prefix: "check-launch:" })) {
        if (record.notified) continue
        const alive = containerRunning()
        console.info("[check-launch] resume", { key, running: alive, capture: !!record.capture, finished: !!(record.outcome ?? record.result), ageMs: record.started ? Date.now() - record.started : undefined })
        // A deploy restarts this Object but keeps its Container running: the command runs on there.
        if (!record.outcome && !record.result && record.capture && alive) { running.push({ key, record }); continue }
        const outcome: CheckOutcome = record.outcome ?? record.result ?? withoutResult(record, objectReset)
        if (!record.outcome) await this.ctx.storage.put(key, { ...record, finished: Date.now(), outcome })
        lost.push({ key, instance: record.instance, outcome })
      }
      for (const { key } of running) this.launching.add(key)
      if (running.length && !await this.ctx.storage.getAlarm()) await this.ctx.storage.setAlarm(Date.now() + this.launchHeartbeat)
      return { lost, running }
    })
    for (const { key, instance, outcome } of lost) this.ctx.waitUntil(this.reportLaunch(key, instance, outcome))
    for (const { key, record } of running) this.ctx.waitUntil(this.reattachLaunch(key, record))
  }

  /** Waits in the Container (never a poll from here) for a launch's command an earlier incarnation
   * started, then reports the result it captured; lost when the Container stopped without one. */
  protected async reattachLaunch(key: string, record: LaunchRecord): Promise<void> {
    const directory = record.capture!
    let outcome: CheckOutcome
    try {
      const container = this.container()
      await (await container.exec(["/bin/sh", "-c", awaitCapturedCommand, "sh", directory])).output()
      const output = await readCapturedCommand({ directory, running: () => container.running, exec: argv => container.exec([...argv]) })
      const secrets = this.secretValues().filter(value => value.length >= 4)
      const redact = (bytes: ArrayBuffer) => secrets.reduce((text, value) => text.replaceAll(value, "[REDACTED]"), decoder.decode(bytes))
      outcome = output ? checkOutcome({ exitCode: output.exitCode, stdout: redact(output.stdout), stderr: redact(output.stderr) })
        : { ...withoutResult(record, container.running ? hostFailed : containerStopped), ...await ranOutOfMemory(() => this.container()) }
      if ("exitCode" in outcome && record.before) outcome = { ...outcome, before: record.before }
    } catch (error) {
      console.warn("[check-launch] reattach failed", { key, error: error instanceof Error ? `${error.name}: ${error.message}`.slice(0, 200) : typeof error })
      outcome = { ...withoutResult(record, containerStopped), ...await ranOutOfMemory(() => this.container()) }
    }
    if ("error" in outcome) console.warn("[check-launch] reattach found no result", { key })
    await this.ctx.storage.put(key, { ...record, finished: Date.now(), outcome } satisfies LaunchRecord)
    this.launching.delete(key)
    await this.reportLaunch(key, record.instance, outcome)
  }

  /** Sends a launch's outcome to its run, retried, never polled; then forgets the outcome. */
  private async reportLaunch(key: string, instance: string, outcome: CheckOutcome): Promise<void> {
    const id = key.slice("check-launch:".length)
    // It asked for an approval. Its run saves it, or goes on in it, before this: only a run that is gone leaves it here.
    if (!this.launching.size && "exitCode" in outcome && outcome.stderr.split("\n").some(line => line.startsWith(CIInternal.approvalRequestMarker)))
      await this.stopBy(Date.now() + approvalHoldMs + 30_000, heldReason, await this.ctx.storage.get<LaunchRecord>(key))
    for (let attempt = 0; ; attempt++) {
      try {
        const record = await this.ctx.storage.get<LaunchRecord>(key)
        // Before its run hears it and ends: the branch would take a check without a result for a failed one.
        if (record?.attempt && "exitCode" in outcome) {
          const { id, context, ships } = record.attempt
          await this.checkSupersede(context).then(branch => branch && recordStoredResult(branch.coordinator, id, outcome.exitCode)).catch(error => {
            if (ships) throw error
            console.warn("[check-launch] its branch doesn't know the result", String(error))
          })
        }
        await this.notifyRun(instance, checkEventType(id), outcome)
        const { outcome: _sent, result: _stored, attempt: _recorded, ...kept } = record ?? { instance }
        await this.ctx.storage.put(key, { ...kept, notified: true, ...("error" in outcome ? { error: outcome.error } : { exitCode: outcome.exitCode }) })
        return
      } catch (error) {
        // A lost event leaves the run waiting until its command's timeout.
        if (attempt === 4) { console.error("[check-launch] could not send the result", { error: String(error) }); return }
        await new Promise(resolve => setTimeout(resolve, 1000 * 2 ** attempt))
      }
    }
  }

  /** Event-driven checks (check-launch.ts): runs one command once, after this call returns, and
   * sends its outcome to the run. A launch seen again (a lost acknowledgement) never runs again. */
  async launchCheck(launch: CheckLaunch, revision?: ContainerSnapshotValue, cachePaths?: ReadonlyArray<string>,
    options?: WorkspaceContainerOptions, environment?: Record<string, string>, bindings?: Record<string, string>): Promise<ReadonlyArray<TimedSpan>> {
    const key = `check-launch:${launch.id}`
    const capture = `/tmp/effect-ci-check-${launch.id.replace(/[^a-zA-Z0-9_-]/g, "")}`
    const fresh = await this.ctx.blockConcurrencyWhile(async () => {
      if (await this.ctx.storage.get(key)) return false
      await this.ctx.storage.put(key, { started: Date.now(), instance: launch.instance, stepId: launch.stepId, capture, begun: false } satisfies LaunchRecord)
      return true
    })
    if (!fresh) return this.spans.take()
    this.launching.add(key)
    this.stopped = undefined
    await unheld(this.ctx.storage)
    if (!await this.ctx.storage.getAlarm()) await this.ctx.storage.setAlarm(Date.now() + this.launchHeartbeat)
    const { command, cwd, stepId, root } = launch
    // `CI.env` bindings: visible to the command only, redacted from its output (run).
    // Its command writes its result into `capture`, which a next incarnation reads (resumeLaunches).
    // A launch reported as never started never starts: its command may be on its way when something else fails.
    let begun = false, over = false
    /** What ran inside its command, once that ended. */
    let calls: ReadonlyArray<TimedSpan> = [], because: Because | undefined, before: BeforeRan | undefined
    /** What this Object did around that command. */
    const around = new SpanLog()
    around.attributes = { ...this.spans.attributes, "ci.run": launch.instance, "ci.step": stepId }
    const execute = async (text: string, attempt?: string) => {
      if (this.stopped) throw new Error(this.stopped)
      this.checkCapture = { directory: capture, around, calls: made => { calls = made }, begins: async () => {
        if (over) throw new Error("Its launch is over")
        begun = true
        const record = await this.ctx.storage.get<LaunchRecord>(key)
        if (!record) return
        await this.ctx.storage.put(key, { ...record, begun: true, ...(before ? { before } : {}), ...(attempt && launch.supersede ? { attempt: { id: attempt, context: launch.supersede.context, ships: Object.keys(launch.supersede.variables ?? {}).length > 0 } } : {}) } satisfies LaunchRecord)
        await this.ctx.storage.sync()
      } }
      return span(`exec: ${execLine(launch.command) ?? "a command of the project"}`, { ...this.spans.attributes, "ci.where": "exec", "ci.run": launch.instance, "ci.step": stepId }, () =>
        this.execute(text, cwd, stepId, revision, cachePaths, root, options, environment, bindings))
        // Written down first: what follows (reading its trace) may reset this Object.
        .then(async result => {
          const record = await this.ctx.storage.get<LaunchRecord>(key)
          if (record && !record.outcome) {
            await this.ctx.storage.put(key, { ...record, result: { ...checkOutcome(result), ...(before ? { before } : {}) } } satisfies LaunchRecord)
            await this.ctx.storage.sync()
          }
          return result
        })
        .finally(() => { this.checkCapture = undefined })
    }
    /** Its result, when the command may not start after it. */
    const runBefore = async ({ command, cwd, environment }: NonNullable<CheckLaunch["before"]>): Promise<CheckOutcome | undefined> => {
      if (this.stopped) throw new Error(this.stopped)
      const name = execLine(command) ?? "a command of the host", start = Date.now()
      const result = await span(`exec: ${name}`, { ...around.attributes, "ci.where": "exec" }, () =>
        this.execute(command, cwd, stepId, revision, cachePaths, root, options, environment))
      const ran: TimedSpan = { name, where: "exec", start, end: Date.now(), ...(hostInstall(command) ? { install: true as const } : {}) }
      if (result.exitCode !== 0) return { ...checkOutcome(result), before: { stdout: "", stderr: "", span: ran, failed: true } }
      before = { stdout: beforeOutput(result.stdout), stderr: beforeOutput(result.stderr), span: ran }
      return undefined
    }
    /** Set once the branch's record has this check's result. */
    let recorded = false
    const work = (async (): Promise<CheckOutcome> => {
      try {
        const [failed, branch] = await Promise.all([launch.before && runBefore(launch.before),
          launch.supersede && around.time("worker", "checkSupersede", () => this.checkSupersede(launch.supersede!.context, around))])
        if (failed) return failed
        // Push-driven: the branch's coordinator sends this Object its events (branchEvent).
        const supersede = branch && { ...branch, subscribe: async (listener: (event: BranchEvent) => void) => {
          const watcher = this.ctx.id.toString()
          this.branchListeners.add(listener)
          await branch.coordinator.watch(watcher)
          return async () => {
            this.branchListeners.delete(listener)
            if (!this.branchListeners.size) await branch.coordinator.unwatch(watcher)
          }
        } } satisfies SupersedeRun
        const bucket = this.keptBuilds?.()
        const files = bucket && keepsFiles(bucket, () => this.container(), cwd, () => this.materialize(stepId, revision, options), keeping => { this.keeping = keeping; this.ctx.waitUntil(keeping) })
        const url = this.taskCacheUrl?.()
        const tasks = url ? { url, fill: (fill: string) => { this.fills.push(async () => {
          if (!this.container().running) return
          // As the check's own command ran, in what it left: `execute` might restore a snapshot.
          const { exitCode, stderr } = await this.run(containerShell(fill, options ?? {}), cwd, options, false, { ...CIInternal.packageCacheEnvironment, ...environment, VP_REMOTE_CACHE: "read-write" }, bindings)
          console.info("[shared-tasks]", exitCode ? `not stored: ${stderr.slice(-300)}` : "stored", stepId)
        }) } } satisfies SharedTasks : undefined
        const result = checkOutcome(supersede ? await runSuperseded(tasks ? { ...supersede, tasks } : supersede, {
          stepId, command, root, cwd, container: this.ctx.id.toString(), run: launch.supersede!.run, commit: launch.supersede!.commit, variables: launch.supersede!.variables, execute,
          readFile: path => this.readFile(path, cwd, stepId, revision, options),
          readFiles: paths => around.time("exec", "read back what it read", () => this.readFiles(paths, cwd, stepId, revision, options)),
          interrupt: reason => this.interrupt(reason),
          because: why => { because = why },
          ...(files ? { files } : {}),
        }) : await execute(command))
        recorded = true
        const did = [...around.take(), ...calls].sort((a, b) => a.start - b.start)
        return "exitCode" in result ? { ...result, ...(did.length ? { calls: did } : {}), ...(because ? { because } : {}), ...(before ? { before } : {}) } : result
      } catch (error) {
        // Never forward the cause: it may name host details. The run reports the command's identity.
        // The operator's log gets the message (the run never does): a lost result must say why.
        over = true
        const running = (() => { try { return this.container().running } catch { return false } })()
        console.warn("[check-launch] no result", { stepId, error: error instanceof Error ? `${error.name}: ${error.message}`.slice(0, 300) : typeof error, running })
        // The command ended, and only what the host did with it failed.
        const record = await this.ctx.storage.get<LaunchRecord>(key)
        return record?.result ?? { ...withoutResult(record && { ...record, begun }, running ? hostFailed : containerStopped), ...await ranOutOfMemory(() => this.container()) }
      }
    })()
    this.ctx.waitUntil(work.then(async outcome => {
      // Kept until it is sent, so a new incarnation of this Object can send it (resumeLaunches).
      const { attempt } = recorded ? {} : await this.ctx.storage.get<LaunchRecord>(key) ?? {}
      await this.ctx.storage.put(key, { instance: launch.instance, stepId, finished: Date.now(), outcome, ...(attempt ? { attempt } : {}) } satisfies LaunchRecord)
      this.launching.delete(key)
      await this.reportLaunch(key, launch.instance, outcome)
    }))
    return this.spans.take()
  }

  /** Where the host keeps what builds wrote, for a day. Without it, every build is made again. No Container gets to it. */
  protected keptBuilds?(): R2Bucket | undefined
  /** Where the host serves Vite+'s results, for the check this Container runs (shared-tasks.ts). */
  protected taskCacheUrl?(): string | undefined
  /** Each stores a check's Vite+ results. They wait for the end of the run: until then another step may use this Container. */
  private fills: Array<() => Promise<void>> = []

  /** What this Container's build wrote is on its way there. */
  private keeping: Promise<void> | undefined

  private gitCheckout: { repository: string; token: string; capability: string; expiresAt: number; failure?: string } | undefined

  /** Called by the host outbound Worker, never exported as a public HTTP route. */
  /** A run's checks fetch the same commit: one fetch from Artifacts serves them all (lever (c)). */
  private gitPackCache(): GitPackCache | undefined {
    const packs = (this.ctx.exports as unknown as { readonly GitPackStore?: DurableObjectNamespace<GitPackStore> }).GitPackStore
    if (!packs) return undefined
    const pack = (key: string) => packs.getByName(key)
    const started = Date.now()
    return {
      take: async key => {
        const found = await pack(key).take()
        console.info("[git-pack-cache]", found ? "hit" : "miss", key.slice(-12), found?.byteLength, Date.now() - started)
        return found
      },
      put: async (key, bytes) => {
        try { await pack(key).put(bytes); console.info("[git-pack-cache] stored", key.slice(-12), bytes.byteLength, Date.now() - started) }
        catch (error) { console.warn("[git-pack-cache] not stored", error instanceof Error ? error.message : String(error)); throw error }
      },
      release: async key => { await pack(key).release() },
      has: async key => pack(key).has(),
      base: async repository => pack(`${repository}:main-base`).base(),
    }
  }

  /** `revision`'s nearest first-parent ancestors, nearest first and read as they are asked for (a host that
   * reads commits overrides it): a stored one is a checkout's baseline. */
  protected async *checkoutAncestors(_repository: string, _revision: string): AsyncGenerator<string> {}

  /** The commit is known, and its check starts seconds later: a host may read now what the check's reuse
   * questions compare. Reads only, and nothing waits for it. */
  protected async prepareQuestions(_repository: string, _revision: string): Promise<void> {}

  async gitCheckoutFetch(request: Request, capability: string): Promise<Response> {
    const checkout = this.gitCheckout
    if (!checkout || checkout.capability !== capability || Date.now() >= checkout.expiresAt) return new Response("Git checkout inactive", { status: 403 })
    const response = await gitCheckoutRequest(request, checkout.repository, checkout.token, fetch, this.gitPackCache())
    const failure = response.headers.get("x-effect-ci-git-failure")
    if (failure && /^(upstream-http-[1-5][0-9]{2}|unexpected-content-type|upstream-transport)$/.test(failure)) checkout.failure = failure
    return response
  }
  private activeStepId: string | undefined
  private dirty = false
  private workingCheckpointId: string | undefined

  // Memory alone cannot distinguish a clean ancestor from command output after
  // the provider object is evicted. No command text or credentials are stored.
  private async workingMutation(): Promise<{ stepId?: string; revisionId?: string } | undefined> {
    return await this.ctx.storage.get("workingMutation") ?? undefined
  }

  private async markMutation(stepId?: string, revisionId?: string): Promise<void> {
    await this.ctx.storage.put("workingMutation", { stepId, revisionId })
    this.dirty = true
  }

  constructor(
    state: DurableObjectState,
    environment: WorkspaceContainerEnvironment,
  ) {
    super(state, environment)
    const container = state.container

    if (!container) {
      throw new Error("No Container is configured for this Durable Object")
    }
    this.resumed = this.resumeLaunches()
  }

  /** Launches this incarnation is running: a launch record without one is lost. */
  private readonly launching = new Set<string>()
  private resumed: Promise<void> = Promise.resolve()
  /** How often a running launch wakes this Object. A reset Object (over its CPU limit, a deploy)
   * runs no code until something calls it: this alarm does, and its constructor reports the lost launch. */
  protected launchHeartbeat = 60_000

  override async alarm(): Promise<void> {
    await this.resumed
    if (this.launching.size) {
      await this.ctx.storage.setAlarm(Date.now() + this.launchHeartbeat)
      // Before a stop below: a report after the Container's last would count it twice.
      if (this.ctx.container) { this.container(); await this.metered?.progress() }
    }
    // A run stopped from outside sends nothing: asked at each heartbeat, so its command (a deploy) stops too.
    for (const key of this.launching) {
      const launch = await this.ctx.storage.get<LaunchRecord>(key)
      if (!launch || !await this.runOver(launch.instance).catch(() => false)) continue
      await this.stopCheck("Its run was stopped").then(async () => { if (launch.stepId) await this.freeSlot(launch.instance, launch.stepId) }).catch(error => console.warn("[check-launch] not stopped; trying again", String(error)))
      break
    }
    await this.sweepDueSnapshots()
    await this.stopDue()
  }

  /** How the host deletes Container snapshots (its account, a short-lived token). Returns the ids
   * that are gone, or undefined when it can't delete at all. Unset: the ledger only records, and
   * never wakes. */
  static deleteSnapshots: ((environment: unknown, ids: ReadonlyArray<string>) => Promise<ReadonlyArray<string> | undefined>) | undefined

  private snapshotDeleter() {
    return (this.constructor as typeof WorkspaceContainer).deleteSnapshots
  }

  /** The ledger wakes only for its next due snapshot: no snapshots, no alarm. `floor` batches the
   * snapshots a burst replaces, and spaces retries of ones storage refused (409: in use). */
  private async armSnapshotSweep(floor = snapshotSweepBatchMs) {
    if (!this.snapshotDeleter()) return
    const entries = await this.ctx.storage.list<LedgerEntry>({ prefix: "snapshot:" })
    if (!entries.size) return
    const due = Math.min(...[...entries.values()].map(entry => entry.at + entry.keepMs))
    // Only kept-until-replaced snapshots (main's latest): nothing to wake for.
    if (!Number.isFinite(due)) return
    const next = Math.max(Date.now() + floor, due)
    const armed = await this.ctx.storage.getAlarm()
    if (armed === null || armed > next) await this.ctx.storage.setAlarm(next)
  }

  private async sweepDueSnapshots() {
    const deleter = this.snapshotDeleter()
    if (!deleter) return
    const due = await this.dueSnapshots()
    if (!due.length) return this.armSnapshotSweep()
    const gone = await deleter(this.env, due).catch(error => {
      console.warn("[snapshots] sweep failed", String(error))
      return [] as ReadonlyArray<string>
    })
    if (!gone) return console.warn("[snapshots] host can't delete snapshots; the ledger stops waking")
    await this.forgetSnapshots(gone)
    console.info("[snapshots] swept", { due: due.length, deleted: gone.length })
    await this.armSnapshotSweep(gone.length < due.length ? snapshotRetryMs : snapshotSweepBatchMs)
  }

  /** Tells the host what each Container uses (apps/effect-ci/src/spend.ts). Unset: nothing is measured. */
  static meter: ((exports: unknown, usage: ContainerUsage) => Promise<void>) | undefined
  private metered: ReturnType<typeof meteredContainer> | undefined

  private container() {
    const container = this.ctx.container

    if (!container) {
      throw new Error("No Container is configured for this Durable Object")
    }

    const meter = (this.constructor as typeof WorkspaceContainer).meter
    if (!meter) return container
    return (this.metered ??= meteredContainer(container, { id: this.ctx.id.toString(), storage: this.ctx.storage,
      waitUntil: work => this.ctx.waitUntil(work), report: usage => meter(this.ctx.exports, usage) })).container
  }

  /** Host-only platform metadata, never a digest supplied by project commands.
   * An unresolved mutable name cannot authorize a whole-container cache restore. */
  async getImageIdentity(options: WorkspaceContainerOptions = {}): Promise<string | undefined> {
    const image = options.image ?? defaultImage
    // A Cloudflare-managed identifier (cloudflare/debian-trixie) is pinned by
    // Cloudflare and has no named-image entry.
    return this.container().images[image] ||
      (/^(?:.+@)?sha256:[a-f0-9]{64}$/.test(image) || /^cloudflare\/[a-z0-9-]+$/.test(image) ? image : undefined)
  }

  /** What this Object did in its Container, until a step of the run takes it (`--profile`). */
  private readonly spans = new SpanLog()
  /** Times `work` among this Object's operations, for `--profile`. */
  protected timed<A>(name: string, work: () => Promise<A>): Promise<A> { return this.spans.time("exec", name, work) }
  /** Resolves `startFork` once a starting Container answers its first command. */
  private onStarted: (() => void) | undefined
  /** When the Container last started answered. What was sent to it before then waited for that. */
  private upAt: number | undefined
  /** Right after a start: resolves when the Container answers. Cloudflare says nothing of the time in between, so the image's download is in it. */
  private answers(from: MachineSource, instance: ContainerInstance = defaultInstance): Promise<unknown> {
    const started = this.onStarted
    this.upAt = undefined
    return this.spans.time("exec", "container.start (includes image pull)", () => this.container().exec(["true"]).then(run => run.output()))
      .then(() => {
        this.upAt = Date.now()
        started?.()
        // Beside the run's own work, which doesn't wait for it.
        const size = typeof instance === "string" ? instance : `${instance.vcpu} vCPU, ${instance.memoryMib} MiB`
        this.ctx.waitUntil(this.spans.measure(async () => {
          const { stdout } = await (await this.container().exec(["/bin/sh", "-c", machineScript])).output()
          return machineFacts(decoder.decode(stdout), size, from)
        }))
      }, () => undefined)
  }
  private readonly up = () => this.upAt

  private async ensureRunning(options: WorkspaceContainerOptions = {}): Promise<void> {
    const { fallbackImage, ...first } = options
    if (!fallbackImage) return this.startWorkspace(first)
    // As the image's user, so the project can't take it away.
    const mark = async () => {
      const { exitCode } = await (await this.container().exec(["touch", CIInternal.otherImageFile])).output()
      if (exitCode !== 0) throw new Error("Could not mark this Container's image")
    }
    if (this.container().running) {
      // The Object may have restarted between the fallback's start and its mark.
      if (await this.ctx.storage.get("otherImage")) await mark()
      return
    }
    await this.ctx.storage.delete("otherImage")
    try { return await this.startWorkspace(first) }
    catch (error) {
      console.warn("[workspace] image didn't start: starting the default one", { image: first.image, error: String(error) })
      if (this.container().running) await this.container().destroy("image didn't start")
      await this.ctx.storage.put("otherImage", true)
      await this.ctx.storage.sync()
      await this.startWorkspace({ ...first, image: fallbackImage })
      await mark()
    }
  }

  private async startWorkspace(options: WorkspaceContainerOptions): Promise<void> {
    const container = this.container()

    if (container.running) {
      return
    }

    if (await this.workingMutation()) {
      throw new Error(uncheckpointedContainerLost)
    }
    const live = await this.ctx.storage.get<string | null>("liveRevision")
    if (live && !await this.ctx.storage.get(`realized:${live}`)) throw new Error(liveRevisionLost)

    const activeCheckpoint = await this.ctx.storage.get<ContainerSnapshotValue>(
      "activeCheckpoint",
    )

    if (activeCheckpoint) {
      container.start({
        containerSnapshot: activeCheckpoint,
        instance: options.instance ?? defaultInstance,
        entrypoint: [...(options.entrypoint ?? ["sleep", "infinity"])],
        enableInternet: true,
      })
      void this.answers("a saved workspace", options.instance)
      await this.waitUntilReady(options)
      // Bookkeeping (when it was last used), not on the start's path.
      this.ctx.waitUntil(this.restoredSnapshot(activeCheckpoint))
      this.workingCheckpointId = activeCheckpoint.id
      this.dirty = false

      return
    }

    const imageName = options.image ?? defaultImage
    const configuredImage = container.images[imageName]
    const provisioned = options.setupCommand ? await this.provisionedImage(configuredImage ?? imageName, options.setupCommand) : undefined
    // An image that already holds everything the setup installs starts faster than any
    // snapshot of it: a cached image starts in ~0.1 s, a snapshot restore took 7–50 s (PERF-START).
    const imageProvisioned = provisioned ? await provisioned.declined() === provisionedByImage : false
    const snapshot = imageProvisioned ? undefined : await provisioned?.get()
    if (snapshot) {
      try {
        container.start({
          containerSnapshot: snapshot,
          instance: options.instance ?? defaultInstance,
          entrypoint: [...(options.entrypoint ?? ["sleep", "infinity"])],
          enableInternet: true,
        })
        void this.answers("the prepared copy", options.instance)
        await this.waitUntilReady(options)
        console.info("[workspace] started from snapshot", { kind: "provisioned image" })
        // Bookkeeping (when it was last used), not on the start's path.
        this.ctx.waitUntil(this.restoredSnapshot(snapshot))
        return
      } catch (error) {
        // A deleted or broken snapshot is only a missed shortcut: provision from the image.
        console.warn("[workspace] provisioned image unavailable", String(error))
        if (container.running) await container.destroy("provisioned image unavailable")
      }
    }

    container.start({
      image: configuredImage ?? imageName,
      instance: options.instance ?? defaultInstance,
      entrypoint: [...(options.entrypoint ?? ["sleep", "infinity"])],
      enableInternet: true,
    })
    const answers = this.answers(imageProvisioned ? "an image that has everything" : "its image, nothing prepared", options.instance)
    if (options.setupCommand) {
      const setupStarted = Date.now()
      // Answers once the image is on this machine and running: what is left of the setup's time is the setup's own.
      const up = answers.then(() => this.upAt && this.upAt - setupStarted)
      const setup = await span("exec: setupCommand", { ...this.spans.attributes, "ci.where": "exec" }, async () => (await container.exec(["/bin/sh", "-c", options.setupCommand!])).output())
      this.spans.add(...setupSpans(decoder.decode(setup.stdout), Date.now()))
      if (setup.exitCode !== 0)
        throw new Error(`Container setup failed: ${(decoder.decode(setup.stderr) || decoder.decode(setup.stdout)).slice(-2000)}`)
      const setupMs = Date.now() - setupStarted
      console.info("[workspace] setup", { ms: setupMs, startMs: await up, image: imageProvisioned ? "provisioned" : "fresh" })
      // The image already had everything (a baked image): starting it beats restoring a snapshot.
      // A snapshot of an image with baked node_modules restores slower than the image starts.
      const baked = provisioned && (await container.exec(["test", "-f", bakedNodeModulesMarker, "-o", "-f", `/workspace/${imageInstallName}`]).then(run => run.output())).exitCode === 0
      if (provisioned && (baked || setupMs < provisionedByImageMs)) {
        if (!imageProvisioned) await provisioned.decline(provisionedByImage).catch(() => undefined)
      } else if (provisioned && !this.provisioning) {
        // Saving it takes 14–20 s: another Container does it, once, and no check waits.
        if (await provisioned.claim()) this.ctx.waitUntil(provisioned.save(options))
      // Taken before any checkout or project command, so it holds only the host's own provisioning.
      } else if (provisioned) {
        try {
          const snapshot = await container.snapshotContainer({ name: "provisioned" })
          await provisioned.put(snapshot)
          // Kept until a newer one replaces it: every push, main's included, starts from it.
          await this.tookSnapshot(snapshot, { slot: provisioned.slot, keepMs: Infinity })
        }
        catch (error) { console.warn("[workspace] provisioned image not saved", String(error)) }
      }
    }
    await this.waitUntilReady(options)
  }

  /** The image after the host's setup command, as a snapshot every workspace of the host
   * starts from instead of provisioning again. Keyed by the image, the setup command
   * (which pins the CLI version) and the week, so the image's own updates arrive within a week. */
  private async provisionedImage(image: string, setupCommand: string) {
    const namespace = (this.ctx.exports as unknown as { WorkspaceContainer?: DurableObjectNamespace<WorkspaceContainer> }).WorkspaceContainer
    if (!namespace) return undefined
    const week = Math.floor(Date.now() / (7 * 86_400_000))
    const sha256 = async (value: unknown) => Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(value)))),
      byte => byte.toString(16).padStart(2, "0")).join("")
    const digest = await sha256([image, setupCommand, week])
    const cached = (name: string) => {
      const store = namespace.get(namespace.idFromName(name))
      return {
        get: () => store.getCachedSnapshot("provisioned").catch(() => undefined),
        put: (snapshot: ContainerSnapshotValue) => store.putCachedSnapshot("provisioned", snapshotValue(snapshot)),
        /** Why this key has no snapshot, recorded when it was declined. */
        declined: () => store.getCachedFingerprint().catch(() => undefined),
        decline: (reason: string) => store.putCachedFingerprint(reason),
        claim: () => store.claimCachedSnapshot("provisioned").catch(() => false),
        save: (options: WorkspaceContainerOptions) => store.saveProvisionedImage(options).catch(error => console.warn("[workspace] provisioned image not saved", String(error))),
      }
    }
    // Next week's snapshot of the same image and setup replaces this one.
    return { ...cached(`provisioned:v1:${digest}`), slot: `provisioned:${await sha256([image, setupCommand])}` }
  }

  private async waitUntilReady(options: WorkspaceContainerOptions): Promise<void> {
    if (options.startCommand) {
      const started = await this.spans.time("exec", "startCommand", async () => (await this.container().exec(["/bin/sh", "-c", options.startCommand!])).output(), this.up)
      if (started.exitCode !== 0)
        throw new Error(`Container start command failed: ${(decoder.decode(started.stderr) || decoder.decode(started.stdout)).slice(-2000)}`)
    }
    if (!options.readyCommand) return

    const ready = await this.spans.time("exec", "readyCommand", () => this.run(containerShell(options.readyCommand!, options), undefined, options), this.up)

    if (ready.exitCode !== 0) {
      throw new Error(ready.stderr || ready.stdout || "Container readiness check failed")
    }
  }

  private async materialize(
    stepId: string,
    revision?: ContainerSnapshotValue,
    options: WorkspaceContainerOptions = {},
  ): Promise<void> {
    const mutation = await this.workingMutation()
    if (mutation) {
      if (!this.container().running) {
        throw new Error(uncheckpointedContainerLost)
      }
      if ((mutation.stepId !== undefined && (mutation.stepId !== stepId || mutation.revisionId !== revision?.id)) ||
        (mutation.stepId === undefined && revision !== undefined)) {
        throw new Error("Workspace has uncheckpointed changes owned by another action or input revision")
      }
      this.activeStepId = stepId
      this.dirty = true
      this.workingCheckpointId = mutation.revisionId
      return
    }

    // One action may read several dependency workspaces with the same paths.
    // Its identity alone does not mean the requested input is materialized.
    // Dirty inputs were checked above and must never be replaced here.
    if (this.activeStepId === stepId && (revision === undefined || this.workingCheckpointId === revision.id)) {
      await this.ensureRunning(options)
      return
    }

    if (!revision) {
      await this.ensureRunning(options)
      this.activeStepId = stepId
      return
    }

    const container = this.container()
    if (revision.checkout && await this.ctx.storage.get<string>("forkCheckout") === revision.id) {
      if (!container.running) throw new Error(forkCheckoutLost)
      this.workingCheckpointId = revision.id
      this.dirty = false
      this.activeStepId = stepId
      return
    }
    if (isLive(revision)) {
      // Never snapshotted: only the live workspace that committed it holds it.
      const current = await this.ctx.storage.get<string | null>("liveRevision")
      if (!container.running && current === revision!.id && await this.ctx.storage.get(`realized:${current}`))
        await this.ensureRunning(options)
      if (!container.running || await this.ctx.storage.get<string | null>("liveRevision") !== revision!.id)
        throw new Error(liveRevisionLost)
      this.workingCheckpointId = revision!.id
      this.dirty = false
      this.activeStepId = stepId
      return
    }
    const canReuse = container.running &&
      this.workingCheckpointId === revision.id &&
      !this.dirty

    if (!canReuse) {
      await this.ctx.storage.put({ activeCheckpoint: revision, liveRevision: null })

      if (container.running) {
        await container.destroy(`Materializing workspace revision ${revision.id}`)
      }

      container.start({
        containerSnapshot: revision,
        instance: options.instance ?? defaultInstance,
        entrypoint: [...(options.entrypoint ?? ["sleep", "infinity"])],
        enableInternet: true,
      })
      await this.waitUntilReady(options)
      await this.restoredSnapshot(revision)
      this.workingCheckpointId = revision.id
      this.dirty = false
    }

    this.activeStepId = stepId
  }

  /** Host-owned network policy, reapplied before every command after starts/restores.
   * `environment` is the host's own environment for this command (commandEnvironment),
   * never a project's: a host may grant a capability per command from it. A host that
   * returns an environment hands the process that one instead, e.g. a credential
   * swapped for a placeholder its outbound proxy authenticates. */
  protected async configureOutbound(_environment?: Record<string, string>): Promise<Record<string, string> | void> {}

  /** Host-owned per-process environment. Never part of workspace options,
   * snapshots, command text or Workflow checkpoint values. */
  protected async processEnvironment(
    _command: ReadonlyArray<string>, _cwd?: string,
  ): Promise<Record<string, string> | undefined> { return undefined }

  /** Every secret value this host may hand a workspace, scrubbed from all command
   * output whatever its variable is called. */
  protected secretValues(): ReadonlyArray<string> { return [] }

  /** What the host says after a command about the requests it made: lines for its stderr. */
  protected outboundNotes(_exitCode: number): ReadonlyArray<string> { return [] }

  /** Host-owned process restrictions. Project commands cannot choose this policy. */
  protected processCommand(command: ReadonlyArray<string>, _cwd: string | undefined,
    _options: WorkspaceContainerOptions): ReadonlyArray<string> { return command }

  /** Host enrollment only: a trusted native command can retain its real result
   * independently of the exec transport. Untrusted projects stay on direct exec. */
  protected captureExecutionResult(_options: WorkspaceContainerOptions): boolean { return false }

  /** A host may record completed command identity/outcome, never raw output. */
  protected capturedExecutionResult(_result: { readonly exitCode: number; readonly recovered: boolean }): void {}

  private async run(
    command: ReadonlyArray<string>,
    cwd?: string,
    options: WorkspaceContainerOptions = {},
    businessCommand = false,
    providedEnvironment?: Record<string, string>,
    bindings?: Record<string, string>,
  ): Promise<ContainerExecutionResult> {
    const checkCapture = businessCommand ? this.checkCapture : undefined
    const outbound = () => this.configureOutbound(providedEnvironment)
    const processVisible = (await (checkCapture ? checkCapture.around.time("worker", "configureOutbound", outbound) : outbound())) ?? providedEnvironment
    const hostEnvironment = await this.processEnvironment(command, cwd)
    const environment = bindings || (processVisible && Object.keys(processVisible).length)
      ? { ...hostEnvironment, ...processVisible, ...bindings } : hostEnvironment
    // The names whose values its output hides. Not a placeholder: that says what went wrong, and gives nothing away.
    const hidden = Object.entries(providedEnvironment ?? {})
      .flatMap(([name, value]) => /TOKEN|SECRET|PASSWORD/.test(name) && value.length >= 4 && value !== `effect-ci-secret-${name}-end` ? [name] : [])
    const secrets = [...this.secretValues(), ...hidden.map(name => providedEnvironment![name]!)]
      .filter(value => value.length >= 4).concat(Object.values(bindings ?? {}).filter(Boolean)).sort((a, b) => b.length - a.length)
    const redact = (text: string) => secrets.reduce((result, value) => result.replaceAll(value, "[REDACTED]"), text)
    /** Its stderr, then what the host has to say. */
    const errors = (bytes: ArrayBuffer | Uint8Array, exitCode: number) => {
      const text = redact(decoder.decode(bytes)), notes = this.outboundNotes(exitCode).map(note => `effect-ci: ${note}\n`).join("")
      return notes && text && !text.endsWith("\n") ? `${text}\n${notes}` : text + notes
    }
    const argv = [...this.processCommand(command, cwd, options)]
    // The CLI stops a step that asks for more memory than its Container has.
    const says = command.some(text => text.includes("EFFECT_CI_HOST_WORKSPACE=1") && text.includes("$r run")) ? { [CIInternal.containerMemoryName]: String(instanceMemoryMib(options.instance ?? defaultInstance)) } : undefined
    const execOptions = cwd || environment || says || options.user ? { ...(cwd ? { cwd } : {}), ...(environment || says ? { env: { ...environment, ...says } } : {}),
      ...(options.user ? { user: options.user } : {}) } : undefined
    if (checkCapture) {
      this.checkCapture = undefined
      try { await this.container().setInactivityTimeout(containerOutlivesObjectMs) }
      catch (error) { console.warn("[check-launch] its Container may stop with this Object", String(error)) }
      await checkCapture.around.time("worker", "storage.sync", checkCapture.begins)
    }
    // Any failure: the kernel may kill a test runner's worker, and the runner, or `effect-ci run`, ends with 1.
    const killed = async (exitCode: number) => businessCommand && exitCode !== 0 ? await ranOutOfMemory(() => this.container()) : {}
    if (businessCommand && (checkCapture || this.captureExecutionResult(options))) {
      if (this.recording) await this.ctx.storage.put(this.recording.key, {
        digest: this.recording.digest, directory: this.recording.directory, started: true,
      } satisfies RecordedCommand)
      // Scrubbed in the Container too: a next incarnation reads the capture without these values.
      const redactEnv = [...Object.keys(bindings ?? {}), ...hidden]
      const asked = Date.now()
      const output = await capturedCommand({ argv,
        ...(redactEnv.length ? { redactEnv } : {}),
        directory: this.recording?.directory ?? checkCapture?.directory ?? `/tmp/effect-ci-command-${crypto.randomUUID()}`,
        ...(this.recording || checkCapture ? { retain: true } : {}),
        running: () => this.container().running,
        exec: args => this.container().exec([...args], execOptions && checkCapture && command.some(text => text.includes("# effect-ci run ")) ? { ...execOptions, env: { ...execOptions.env, [CIInternal.callsName]: callsFile(checkCapture.directory) } } : execOptions),
      })
      const [first] = output.calls ?? [], last = output.calls?.at(-1)
      if (first && last) checkCapture?.around.add({ name: "container.exec", where: "exec", start: Math.min(asked, first.start), end: first.start },
        { name: "read its result back", where: "exec", start: last.end, end: Math.max(last.end, Date.now()) })
      checkCapture?.calls((output.calls ?? []).map(call => ({ ...call, name: shownLine(call.name, redact).slice(2), ...(call.script ? { script: shownScript(call.script, redact) } : {}) })))
      try { this.capturedExecutionResult({ exitCode: output.exitCode, recovered: output.recovered }) }
      catch { /* reporting cannot change or replay the completed command */ }
      return { exitCode: output.exitCode, stdout: redact(decoder.decode(output.stdout)), stderr: errors(output.stderr, output.exitCode), ...await killed(output.exitCode) }
    }
    const process = await this.container().exec(argv, execOptions)
    const output = await process.output()
    return { exitCode: output.exitCode, stderr: errors(output.stderr, output.exitCode), stdout: redact(decoder.decode(output.stdout)), ...await killed(output.exitCode) }
  }

  /** Whether this check's Container is still the one that asked for an approval, with what it did there. */
  async holds(): Promise<boolean> {
    return this.container().running && !!await this.workingMutation()
  }

  /** Stops everything running in this workspace: a superseded check, whose workspace is discarded. */
  async interrupt(reason: string): Promise<void> {
    const container = this.container()
    if (container.running) await container.destroy(reason)
  }

  /** For a run that ended: nothing of it runs here once this returns, nor starts later. */
  async stopCheck(reason: string): Promise<void> {
    this.stopped = reason
    // A start still on its way would come up after its destroy.
    if (this.forking) await within(this.forking.done.catch(() => undefined), this.stopTimeout)
    await within(this.interrupt(reason), this.stopTimeout)
    if (this.container().running) throw new Error("Its Container still runs")
  }
  private stopped: string | undefined

  /** `interrupt`, without waiting the 2–3 s a Container takes to go: its run has nothing left to ask it.
   * True: it first stores Vite+ results, so it still counts for the host's cap, and frees the slot `frees` itself once it stopped. */
  async release(reason: string, frees?: { readonly instance: string; readonly stepId: string }): Promise<boolean> {
    await this.ctx.storage.put("released", true)
    const fills = this.fills.splice(0)
    // The alarm stops it even if this Object restarts meanwhile.
    await this.stopBy(Date.now() + (fills.length ? fillLimitMs : 0), reason, fills.length ? frees : undefined)
    // Its run is over, and doesn't wait for this either.
    this.ctx.waitUntil((async () => {
      await within(this.keeping ?? Promise.resolve(), 8_000).catch(() => undefined)
      if (fills.length) {
        const all = async () => { for (const fill of fills) await fill() }
        await within(all(), fillLimitMs).catch(error => console.warn("[shared-tasks] not stored", String(error)))
        await this.stopBy(Date.now(), reason, frees)
      }
      await this.stopDue()
    })())
    return fills.length > 0 && !!frees
  }

  /** Written down before anyone moves on, with an alarm: a restart of this Object, or a destroy that
   * failed, never leaves the Container running and billed. */
  private async stopBy(at: number, reason: string, frees?: { readonly instance: string; readonly stepId?: string }): Promise<void> {
    await this.ctx.storage.put("stopBy", { at, reason, ...(frees?.stepId ? { frees: { instance: frees.instance, stepId: frees.stepId } } : {}) })
    await this.ctx.storage.setAlarm(Math.max(at, Date.now() + stopRetryMs))
  }

  private async stopDue(): Promise<void> {
    const stop = await this.ctx.storage.get<{ at: number; reason: string; tries?: number; frees?: { instance: string; stepId: string } }>("stopBy")
    if (!stop) return
    if (stop.at > Date.now()) return this.ctx.storage.setAlarm(stop.at)
    const tries = (stop.tries ?? 0) + 1, retryAt = Date.now() + stopRetryMs * 2 ** (tries - 1)
    // Before the try: one that hangs, or restarts this Object, still counts.
    await this.ctx.storage.put("stopBy", { ...stop, tries })
    await this.ctx.storage.setAlarm(retryAt)
    try {
      // A start still on its way would come up after its destroy.
      const starting = this.forking && await within(this.forking.done.catch(() => undefined), this.stopTimeout).then(() => false, () => true)
      await within(this.interrupt(stop.reason), this.stopTimeout)
      if (starting) throw new Error("It was still starting")
      // Whoever still needs it starts it again.
      this.forking = undefined
      if (stop.frees) await this.freeSlot(stop.frees.instance, stop.frees.stepId)
    } catch (error) {
      if (tries < stopTries) return console.warn("[workspace] not stopped; trying again", String(error))
      console.error(`[workspace] not stopped after ${tries} tries; Cloudflare stops it once this Object is idle`, String(error))
    }
    await this.ctx.storage.delete("stopBy")
    if (!this.launching.size) await this.ctx.storage.deleteAlarm()
  }
  protected stopTimeout = stopTimeoutMs

  /** The host's snapshot ledger (instance `snapshots:v1`): when each snapshot was taken or last
   * restored. Snapshots are kept only while they're reused; the host deletes `dueSnapshots`. */
  private snapshotLedger() {
    // No exports (a test harness's context): no ledger, so nothing is recorded or swept.
    const namespace = (this.ctx.exports as unknown as { WorkspaceContainer?: DurableObjectNamespace<WorkspaceContainer> } | undefined)?.WorkspaceContainer
    return namespace?.get(namespace.idFromName(snapshotLedgerName))
  }

  private async tookSnapshot(snapshot: ContainerSnapshotValue, options: { readonly slot?: string; readonly keepMs?: number } = {}) {
    await this.snapshotLedger()?.recordSnapshot(snapshot.id, options).catch(error => console.warn("[snapshots] not recorded", String(error)))
  }

  private async restoredSnapshot(snapshot: ContainerSnapshotValue) {
    await this.snapshotLedger()?.touchSnapshot(snapshot.id).catch(() => undefined)
  }

  /** Records a snapshot. A newer snapshot in the same slot makes the previous one due at once. */
  async recordSnapshot(id: string, options: { readonly slot?: string; readonly keepMs?: number } = {}): Promise<void> {
    const replaced = options.slot ? await this.ctx.storage.get<string>(`slot:${options.slot}`) : undefined
    await this.ctx.storage.put<unknown>({
      [`snapshot:${id}`]: { at: Date.now(), keepMs: options.keepMs ?? snapshotKeepMs },
      ...(options.slot ? { [`slot:${options.slot}`]: id } : {}),
      ...(replaced && replaced !== id ? { [`snapshot:${replaced}`]: { at: 0, keepMs: 0 } } : {}),
    })
    await this.armSnapshotSweep()
  }

  /** Every snapshot kept in a slot named `prefix…` is due now: nothing starts from it any more. */
  async retireSlots(prefix: string): Promise<void> {
    const slots = await this.ctx.storage.list<string>({ prefix: `slot:${prefix}` })
    if (!slots.size) return
    await this.ctx.storage.put<unknown>(Object.fromEntries([...slots.values()].map(id => [`snapshot:${id}`, { at: 0, keepMs: 0 }])))
    await this.ctx.storage.delete([...slots.keys()])
    await this.armSnapshotSweep()
  }

  async touchSnapshot(id: string): Promise<void> {
    const entry = await this.ctx.storage.get<LedgerEntry>(`snapshot:${id}`)
    if (entry?.keepMs) await this.ctx.storage.put(`snapshot:${id}`, { ...entry, at: Date.now() })
  }

  /** Snapshots not restored within their keep time (24 hours by default), or replaced. */
  async dueSnapshots(now: number = Date.now()): Promise<ReadonlyArray<string>> {
    const entries = await this.ctx.storage.list<LedgerEntry>({ prefix: "snapshot:" })
    return [...entries].filter(([, entry]) => entry.at + entry.keepMs <= now).map(([key]) => key.slice("snapshot:".length))
  }

  async forgetSnapshots(ids: ReadonlyArray<string>): Promise<void> {
    for (let i = 0; i < ids.length; i += 128) await this.ctx.storage.delete(ids.slice(i, i + 128).map(id => `snapshot:${id}`))
  }

  async getCachedSnapshot(key: string): Promise<ContainerSnapshotValue | undefined> {
    return this.ctx.storage.get<ContainerSnapshotValue>(`cache:${key}`)
  }

  async putCachedSnapshot(
    key: string,
    snapshot: ContainerSnapshotValue,
  ): Promise<void> {
    await this.ctx.storage.put(`cache:${key}`, snapshot)
  }

  /** Provisions this (cache) Object's own Container, only to snapshot it. */
  private provisioning = false
  async saveProvisionedImage(options: WorkspaceContainerOptions): Promise<void> {
    this.provisioning = true
    // Longer than any setup: if this Object restarts meanwhile, the alarm stops its Container.
    await this.stopBy(Date.now() + 10 * 60_000, "Provisioning took too long")
    try { await this.ensureRunning(options) }
    finally {
      this.provisioning = false
      await this.release("Provisioned")
    }
  }

  /** Whether the caller takes this snapshot: false while there is one, or another took the claim
   * within 10 minutes (longer ago, it died taking it). */
  async claimCachedSnapshot(key: string): Promise<boolean> {
    return this.ctx.blockConcurrencyWhile(async () => {
      const claimed = await this.ctx.storage.get<number>(`claim:${key}`)
      if (await this.ctx.storage.get(`cache:${key}`) || (claimed && Date.now() - claimed < 600_000)) return false
      await this.ctx.storage.put(`claim:${key}`, Date.now())
      return true
    })
  }

  async getCachedFingerprint(): Promise<string | undefined> {
    return this.ctx.storage.get<string>("cache:fingerprint")
  }

  async putCachedFingerprint(fingerprint: string): Promise<void> {
    await this.ctx.storage.put("cache:fingerprint", fingerprint)
  }

  /** Materialize a host-read source export into a fresh, fixed workspace (Python image required). */
  async materializeSource(files: ReadonlyArray<SourceFile>, options: WorkspaceContainerOptions = {}): Promise<void> {
    const manifest = JSON.stringify(files)
    if (files.length > 1000 || new TextEncoder().encode(manifest).length > 96 * 1024) throw new Error("Source manifest limit exceeded")
    await this.ensureRunning(options)
    await this.markMutation()
    const result = await this.run(["python3", "-c", [
      "import base64,json,pathlib,shutil,sys",
      "files=json.loads(sys.argv[1]); root=pathlib.Path('/workspace/repository')",
      "for f in files:",
      " p=pathlib.PurePosixPath(f['path'])",
      " if p.is_absolute() or not p.parts or any(s in ('','.','..') for s in f['path'].split('/')) or '\\\\' in f['path'] or '\\x00' in f['path']: raise ValueError('Invalid source path')",
      "if root.exists(): shutil.rmtree(root)",
      "root.mkdir(parents=True)",
      "for f in files:",
      " p=root/f['path']; p.parent.mkdir(parents=True,exist_ok=True)",
      " p.write_bytes(base64.b64decode(f['base64'],validate=True)); p.chmod(0o755 if f['executable'] else 0o644)",
    ].join("\n"), manifest])
    if (result.exitCode !== 0) throw new Error("Source materialization failed")
    this.dirty = true
  }

  async checkout(...given: Parameters<WorkspaceContainer["checkOut"]>): Promise<ReadonlyArray<TimedSpan>> {
    await this.checkOut(...given)
    return this.spans.take()
  }

  /** The stored ancestor a checkout of `revision` starts from: only the commits after it come from upstream (or the store:
   * the push prefetched them). Asked for once, as soon as the commit is known; with a token, those commits are fetched too. */
  private gitAhead(repository: string, revision: string, token?: string): Promise<string | undefined> {
    this.questionsAhead(repository, revision)
    const packs = this.gitPackCache()
    if (!packs) return Promise.resolve(undefined)
    const started = Date.now(), key = `${repository} ${revision}`
    const ask = () => checkoutBaseline(repository, revision, this.checkoutAncestors(repository, revision), packs).catch(() => undefined)
    if (this.ahead?.key !== key) this.ahead = { key, baseline: ask() }
    // Asked at the push, it may have come before the commit it could start from was stored: asked again for the checkout.
    else if (token && !this.ahead.prefetch) this.ahead.baseline = this.ahead.baseline.then(found => found ?? ask())
    const { ahead } = this
    if (token) ahead.prefetch ??= ahead.baseline.then(baseline => prefetchCheckout(repository, revision, token, packs, fetch, baseline))
      .then(() => console.info("[phase] prefetch", { ms: Date.now() - started }), error => console.warn("[phase] prefetch failed", String(error)))
    return ahead.baseline
  }
  private ahead: { readonly key: string; baseline: Promise<string | undefined>; prefetch?: Promise<void> } | undefined
  /** `prepareQuestions`, once for a commit. */
  private questionsAhead(repository: string, revision: string): void {
    const key = `${repository} ${revision}`
    if (this.questioned === key || !this.gitPackCache()) return
    this.questioned = key
    this.ctx.waitUntil(this.prepareQuestions(repository, revision).catch(error => console.warn("[supersede] not prepared", String(error))))
  }
  private questioned: string | undefined

  private async checkOut(
    repository: string,
    revision: string,
    targetDirectory = defaultTargetDirectory,
    options: WorkspaceContainerOptions = {},
    token?: string,
    cachePaths: ReadonlyArray<string> = [],
  ): Promise<void> {
    const started = Date.now()
    this.spans.attributes = { "ci.commit": revision }
    // The commit's pack, fetched while the Container starts: the fetch below reads it.
    const baselineChoice = token ? this.gitAhead(repository, revision, token) : Promise.resolve(undefined)
    this.ahead = undefined
    await this.ensureRunning(options)
    const running = Date.now()
    await this.markMutation()

    // Disable credential helpers, inherited headers, redirects and repository hooks.
    // These are non-secret switches: only the host proxy has authentication.
    const gitPolicy = ["-c", "credential.helper=", "-c", "http.extraHeader=", "-c", "http.followRedirects=false", "-c", "core.hooksPath=/dev/null"]
    // Where a check's checkout spends its time (lever (c), docs: dog-1-fork-time).
    const ms: Record<string, number> = {}
    let mark = Date.now()
    const lap = (name: string) => { const now = Date.now(); ms[name] = now - mark; mark = now }
    // One exec, not four: right after a fast snapshot restore each exec round trip is slow, and the
    // first git request reached the Worker ~2.2 s after the start (DOG-1). It runs while the
    // host's outbound proxy is set up. It persists the canonical, token-free source identity.
    const prepare = () => this.spans.time("exec", "git init", () => this.run(["sh", "-c", [
      'T="$1"; R="$2"; shift 2',
      "command -v git >/dev/null || exit 3",
      // An empty repository, not a clone: the shallow fetch below brings the one commit.
      'if [ -d "$T/.git" ]; then echo existing; else git init -q "$T" && git -C "$T" remote add origin "$R" || exit 4; fi',
      'git "$@" -C "$T" remote set-url origin "$R" || exit 5',
    ].join("\n"), "sh", targetDirectory, repository, ...gitPolicy]))

    // Read through a function: the proxy (intercept) sets it while this method awaits.
    const proxyFailure = (): string | undefined => this.gitCheckout?.failure
    if (this.gitCheckout) throw new Error("Git checkout already active")
    let remote = repository
    const intercept = async () => {
      if (!token) return
      const path = checkoutRepositoryPath(repository)
      const outbound = (this.ctx.exports as unknown as {
        GitCheckoutOutbound: (options: { props: { workspaceId: string; capability: string } }) => Fetcher
      }).GitCheckoutOutbound
      if (!outbound) throw new Error("Authenticated checkout requires the host GitCheckoutOutbound export")
      const capability = crypto.randomUUID()
      await this.container().interceptOutboundHttp(gitCheckoutHost, outbound({ props: { workspaceId: this.ctx.id.toString(), capability } }))
      this.gitCheckout = { repository, token, capability, expiresAt: Date.now() + 10 * 60_000 }
      remote = `http://${gitCheckoutHost}/${path}`
    }
    try {
      let [prepared] = await Promise.all([prepare(), intercept()])
      if (prepared.exitCode === 3) {
        const installGit = await this.run(containerShell(
          "apt-get update && apt-get install --yes --no-install-recommends ca-certificates git", options,
        ))
        if (installGit.exitCode !== 0) throw new Error(installGit.stderr || installGit.stdout || "git installation failed")
        prepared = await prepare()
      }
      if (prepared.exitCode === 4)
        throw token ? new Error(proxyFailure() ? `Authenticated git clone failed (${proxyFailure()})` : authenticatedGitFailure("clone", prepared.stderr).message) : new Error(prepared.stderr || prepared.stdout || "git clone failed")
      if (prepared.exitCode !== 0) throw new Error("Git source identity update failed")
      const existing = prepared.stdout.includes("existing")
      lap("init")
      // No tag following: it is one more round-trip to the server (ls-refs, ~0.5 s).
      const fetchCommit = (depth: ReadonlyArray<string>, commit: string) => this.spans.time("exec", ["git fetch --no-tags", ...depth].join(" "), () => this.run(["git", ...gitPolicy, "-C", targetDirectory, "fetch", "--no-tags", ...depth, remote, commit]))
      // A restored workspace (a snapshot with a checkout) already holds an ancestor:
      // pinned as the baseline ref, the fetch below brings only the commits after it.
      const restored = existing ? await restoredBaseline(argv => this.run([...argv]), targetDirectory, revision, this.checkoutAncestors(repository, revision)).catch(() => undefined) : undefined
      const baseline = !existing ? await this.spans.time("worker", "checkoutBaseline", () => baselineChoice) : undefined
      // From a baseline: its pack from the store, then only the commits after it (they descend
      // from it, so the shallow repository's `have` bounds the fetch). Any failure: the plain fetch.
      // The baseline needs a ref: Git only offers what refs point at as `have` (FETCH_HEAD alone
      // got the full pack again).
      const delta = baseline && (await fetchCommit(["--depth=1"], `${baseline}:refs/effect-ci/baseline`)).exitCode === 0 ? await fetchCommit([], revision) : undefined
      if (baseline) ms.baseline = delta?.exitCode === 0 ? 1 : 0
      const onRestored = restored && !delta ? await fetchCommit([], revision) : undefined
      if (restored) ms.restored = onRestored?.exitCode === 0 ? 1 : 0
      const fetch = delta?.exitCode === 0 ? delta : onRestored?.exitCode === 0 ? onRestored : await fetchCommit(["--depth=1"], revision)

      if (fetch.exitCode !== 0) {
        throw token ? new Error(proxyFailure() ? `Authenticated git fetch failed (${proxyFailure()})` : authenticatedGitFailure("fetch", fetch.stderr).message) : new Error(fetch.stderr || fetch.stdout || "git fetch failed")
      }

      lap("fetch")
      // Revoke before checking out project-controlled files or running any hooks.
      this.gitCheckout = undefined
      const checkout = await this.spans.time("exec", "git checkout --force FETCH_HEAD", () => this.run([
        "git",
        ...gitPolicy,
        "-C",
        targetDirectory,
        "checkout",
        "--force",
        "FETCH_HEAD",
      ]))

      if (checkout.exitCode !== 0) {
        throw new Error(checkout.stderr || checkout.stdout || "git checkout failed")
      }

      lap("checkout")
      // The project's image: its install stays when this commit's would do the same (image-install.ts).
      const image = await this.spans.time("exec", "use the image's install", () => this.run(["sh", "-c", useImageInstall, "sh", targetDirectory, ...cachePaths]))
      if (image.exitCode === 0) console.info("[checkout]", image.stderr.trim())
      else {
        if (image.exitCode !== 3) console.warn("[checkout] the image's install isn't used", image.stderr.slice(-500))
        // A cache snapshot is transport, not the next run's source workspace. Keep
        // only the declared cache directories; stale outputs and dependencies go away.
        // An image may carry node_modules installed from one lockfile (bakedNodeModulesMarker):
        // kept only when this checkout has that exact lockfile, so its install has nothing to do.
        const baked = (await this.spans.time("exec", "sha256sum <lockfile>", () => this.run(["sh", "-c", bakedNodeModulesCheck, "sh", targetDirectory, bakedNodeModulesMarker]))).exitCode === 0
        if (baked) ms.baked = 1
        const clean = await this.spans.time("exec", "git clean -ffdx", () => this.run(cleanCheckoutCommand(targetDirectory, baked ? [...cachePaths, "node_modules"] : cachePaths)))
        if (clean.exitCode !== 0) {
          throw new Error(clean.stderr || clean.stdout || "git clean failed")
        }
      }
      lap("clean")
    } finally {
      // Failure, timeout/restart, and cache re-checkout all fail closed. State is
      // deliberately memory-only: snapshots and durable storage contain no token.
      this.gitCheckout = undefined
      console.info("[phase] checkout", { container: running - started, git: Date.now() - running, ...ms })
    }
  }

  /** A serial action continues in this live workspace when its input revision
   * is exactly what this workspace last committed and no other action owns it.
   * Snapshots stay durability only: they are restored after a lost container,
   * never between serial actions. A durable claim keeps the choice stable when
   * the Workflow replays; parallel consumers of the same revision fork. */
  async claimLineage(stepId: string, revisionId: string): Promise<boolean> {
    return this.ctx.blockConcurrencyWhile(async () => {
      // The decision itself is durable: a replay (after a wait that let the container
      // stop) must route a finished action the same way, not fork it from a live
      // revision that no longer exists. The current claim has since moved on.
      const key = `lineageRoute:${JSON.stringify([stepId, revisionId])}`
      const decided = await this.ctx.storage.get<boolean>(key)
      if (decided !== undefined) return decided
      const decide = async (primary: boolean) => {
        await this.ctx.storage.put(key, primary)
        return primary
      }
      const claim = await this.ctx.storage.get<{ stepId: string; revisionId: string }>("lineageClaim")
      if (claim) return decide(claim.stepId === stepId && claim.revisionId === revisionId)
      if (await this.workingMutation()) return decide(false)
      const current = await this.ctx.storage.get<string | null>("liveRevision") ||
        (await this.ctx.storage.get<ContainerSnapshotValue>("activeCheckpoint"))?.id
      if (current !== revisionId) return decide(false)
      await this.ctx.storage.put("lineageClaim", { stepId, revisionId })
      return decide(true)
    })
  }

  /** Commit an action without a snapshot: the next serial action continues in
   * this live container. A lost container fails the run (rerun it); a fork or
   * output inspection snapshots it on demand while it is still current. */
  async commitLive(name: string, commit: WorkspaceCommit): Promise<ContainerSnapshotValue> {
    const committed = await this.ctx.storage.get<CommittedWorkspace>(`committed:${name}`)
    if (committed) {
      if (committed.stepId !== commit.stepId || committed.cwd !== commit.cwd || committed.revisionId !== commit.revision?.id)
        throw new Error("Immutable workspace commit belongs to another action or input revision")
      await this.releaseLineage(commit.stepId)
      return snapshotValue(committed.snapshot)
    }
    if (!await this.exists(".", commit.cwd, commit.stepId, commit.revision, commit.options))
      throw new Error("Cannot commit a missing workspace")
    const snapshot: ContainerSnapshotValue = { id: `live:${crypto.randomUUID()}`, name, size: 0 }
    await this.ctx.storage.put({
      liveRevision: snapshot.id,
      [`committed:${name}`]: { snapshot, stepId: commit.stepId, cwd: commit.cwd, revisionId: commit.revision?.id },
      workingMutation: null,
    })
    this.activeStepId = undefined
    this.dirty = false
    this.workingCheckpointId = snapshot.id
    await this.releaseLineage(commit.stepId)
    return snapshot
  }

  /** Whether this fork Container holds its own checkout of the run's checkout revision. One that a push began counts
   * only when it finished, in this very Container and from the same things: anything less, and the Container goes. */
  async hasForkCheckout(...given: ForkCheckout): Promise<boolean> {
    if (this.container().running && await this.ctx.storage.get<string>("forkCheckout") === given[0]) return true
    if (!this.checkingOut && !await this.ctx.storage.get("early")) return false
    if (this.checkingOut) await within(this.checkingOut.catch(() => undefined), this.earlyTimeout).catch(() => undefined)
    const early = await this.ctx.storage.get<{ readonly from: string; readonly done?: true }>("early")
    if (early?.done && early.from === checkedOutFrom(given) && this.container().running) {
      await this.ctx.storage.put("forkCheckout", given[0])
      await this.ctx.storage.delete("early")
      this.workingCheckpointId = given[0]
      return true
    }
    // Its Object restarted, it failed or it takes too long: its git may still write there, or left its work half done.
    await this.stopStarting("Its early checkout didn't finish")
    await this.ctx.storage.delete(["early", "workingMutation", "forkCheckout"])
    return false
  }
  private earlyTimeout = 30_000

  /** `checkoutFork` before the run asks: from the push that made the run, in the Container `startAhead` started. Files
   * only: nothing of the project runs, and the token stays with the host. It starts no Container. */
  async checkoutAhead(...given: ForkCheckout): Promise<void> {
    const [, repository, revision, targetDirectory, options, token] = given
    // `ahead` last, with nothing awaited after it: once a run took the Container, the checkout is the run's.
    if (await this.ctx.storage.get("released") || await this.ctx.storage.get("ahead") !== startedFrom(options ?? {}) || this.checkingOut) return
    if (token) void this.gitAhead(repository, revision, token)
    const checkOut = async () => {
      // Before anything else: from here on, a run finds it finished or throws it away.
      const early = { from: checkedOutFrom(given) }
      await this.ctx.storage.put("early", early)
      await this.forking?.done
      // Last, with nothing awaited after it: `checkOut` starts a Container that isn't there.
      if (await this.ctx.storage.get("released") || !this.container().running) throw new Error("Its Container is gone")
      await this.checkOut(repository, revision, targetDirectory, options, token)
      // Not when it was stopped meanwhile: another Container may be there by now.
      if (this.checkingOut !== checkingOut || await this.ctx.storage.get("released") || !this.container().running) throw new Error("Its Container is gone")
      await this.ctx.storage.delete("workingMutation")
      this.dirty = false
      await this.ctx.storage.put("early", { ...early, done: true })
    }
    const checkingOut = this.checkingOut = this.spans.time("worker", "checkout, begun by the push", checkOut)
    try { await checkingOut } finally { if (this.checkingOut === checkingOut) this.checkingOut = undefined }
  }
  private checkingOut: Promise<void> | undefined

  /** A fork of the run's unchanged checkout: start a fresh Container from the
   * run's image and check the commit out, instead of restoring a snapshot. The
   * image provides the environment (tools, a prefetched dependency store); the
   * fork's own commands install from it. A lost fork checks out again. */
  async checkoutFork(...[revisionId, repository, revision, targetDirectory = defaultTargetDirectory, options = {}, token]: ForkCheckout): Promise<void> {
    if (token) void this.gitAhead(repository, revision, token)
    // Started by startFork, its setup maybe still running: wait for it. A failed start is tried again.
    const { forking } = this
    this.forking = undefined
    if (forking?.revisionId === revisionId) await forking.done.catch(() => undefined)
    if (!this.container().running) await this.ctx.storage.delete(["workingMutation", "forkCheckout"])
    await this.checkOut(repository, revision, targetDirectory, options, token)
    await this.ctx.storage.delete("workingMutation")
    await this.ctx.storage.put("forkCheckout", revisionId)
    this.workingCheckpointId = revisionId
    this.activeStepId = undefined
    this.dirty = false
  }

  /** Starts the Container of a fork that checks out next, and returns once it answers, so the run's
   * steps time the start and the checkout apart. What the host sets up in it (nothing, in a baked
   * image) goes on meanwhile, and counts as the checkout's. */
  async startFork(revisionId: string, repository: string, revision: string, options: WorkspaceContainerOptions = {}): Promise<void> {
    const early = await this.ctx.storage.get<string>("ahead")
    if (early !== undefined) {
      // Its run takes the Container, unless it would start another one: that one it starts itself.
      if (early !== startedFrom(options)) await this.stopStarting("Its run starts from something else")
      await this.ctx.storage.delete(["ahead", "stopBy"])
    }
    await this.fork(revisionId, repository, revision, options)
  }

  /** Called while a push still asks whether its checks must run: this Object's first start (~0.4 s) is over by the time
   * they must. It does nothing else, and starts no Container. */
  async wake(): Promise<void> {}

  /** `startFork` before the run asks: from the push that makes the run. No secret is in it, and of the project
   * at most its files (`checkoutAhead`). It stops after `keepMs` unless its run took it, and never starts for a check
   * that already started or ended. */
  async startAhead(revisionId: string, repository: string, revision: string, options: WorkspaceContainerOptions, keepMs: number): Promise<void> {
    if (await this.ctx.storage.get("ahead") !== undefined || await this.ctx.storage.get("released") || this.forking || this.container().running) return
    await this.ctx.storage.put("ahead", startedFrom(options))
    await this.stopBy(Date.now() + keepMs, "Its run never used it")
    await this.fork(revisionId, repository, revision, options, true)
  }

  /** The run that `startAhead` was for never came to be: its Container stops now, not after `keepMs`. One that a run took stays. */
  async stopAhead(reason: string): Promise<void> {
    if (await this.ctx.storage.get("ahead") === undefined) return
    await this.stopBy(Date.now(), reason)
    this.ctx.waitUntil(this.stopDue())
  }

  private async fork(revisionId: string, repository: string, revision: string, options: WorkspaceContainerOptions, byPush = false): Promise<void> {
    this.spans.attributes = { "ci.commit": revision }
    if (this.forking?.revisionId !== revisionId) {
      if (this.container().running) return
      await this.earlyOver()
      await this.ctx.storage.delete(["workingMutation", "forkCheckout", "early", ...(byPush ? [] : ["stopBy"])])
      // Needs no Container: what a checkout asks first is answered by the time it has one. A push looks for the
      // commit it starts from itself (`checkoutAhead` comes after that): asked here too, both would read it from Artifacts.
      if (byPush) this.questionsAhead(repository, revision)
      else void this.gitAhead(repository, revision)
      const started = new Promise<void>(resolve => { this.onStarted = resolve })
      const done = this.ensureRunning(options).finally(() => { this.onStarted = undefined })
      const forking = this.forking = { revisionId, started, done }
      // A failed start is no start: whoever asks next starts it again.
      this.ctx.waitUntil(done.catch(() => { if (this.forking === forking) this.forking = undefined }))
    }
    const { started, done } = this.forking
    await Promise.race([started, done])
  }

  /** Stops this fork's Container, or the start still on its way, so another can start. */
  private async stopStarting(reason: string): Promise<void> {
    if (this.forking) await within(this.forking.done.catch(() => undefined), this.stopTimeout)
    await within(this.interrupt(reason), this.stopTimeout)
    if (this.container().running) throw new Error("Its Container still runs")
    await this.earlyOver()
    this.forking = undefined
  }
  /** A checkout that a push began ends with its Container, before another one starts: its next command would run there. */
  private async earlyOver(): Promise<void> {
    const { checkingOut } = this
    if (!checkingOut) return
    this.checkingOut = undefined
    try { await within(checkingOut.catch(() => undefined), this.stopTimeout) }
    catch (error) { this.checkingOut = checkingOut; throw error }
  }
  private forking: { readonly revisionId: string; readonly started: Promise<void>; readonly done: Promise<void> } | undefined

  /** Snapshot a live revision for a fork or an output inspection, once. */
  async realizeLive(revisionId: string): Promise<ContainerSnapshotValue> {
    return this.ctx.blockConcurrencyWhile(async () => {
      const realized = await this.ctx.storage.get<ContainerSnapshotValue>(`realized:${revisionId}`)
      if (realized) return snapshotValue(realized)
      if (!this.container().running || await this.workingMutation() ||
        await this.ctx.storage.get<string | null>("liveRevision") !== revisionId) throw new Error(liveRevisionLost)
      const snapshot = await this.container().snapshotContainer({ name: `realize-${revisionId.slice(5)}` })
      await this.tookSnapshot(snapshot)
      await this.ctx.storage.put({ [`realized:${revisionId}`]: snapshot, activeCheckpoint: snapshot })
      return snapshotValue(snapshot)
    })
  }

  /** Git index hashes of dependency/toolchain inputs; no project code runs. */
  async environmentFingerprint(cwd: string, options: WorkspaceContainerOptions = {}): Promise<string> {
    await this.materialize("$environment", undefined, options)
    const result = await this.run(["git", "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", "-C", cwd, "ls-files", "-s", "-z"])
    if (result.exitCode !== 0) throw new Error(result.stderr || "Could not read the environment inputs")
    const entries = result.stdout.split("\0").filter(entry => environmentFiles.test(entry.slice(entry.indexOf("\t") + 1))).sort()
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(entries.join("\n")))
    return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, "0")).join("")
  }

  private async releaseLineage(stepId: string): Promise<void> {
    const claim = await this.ctx.storage.get<{ stepId: string }>("lineageClaim")
    if (claim?.stepId === stepId) await this.ctx.storage.delete("lineageClaim")
  }

  /** Only a fixed Git read is allowed here. Never mark command ownership or
   * checkpoint a query as business work; dirty/lost work remains guarded. */
  async sourceChanges(comparison: CI.SourceComparison, cwd: string, options: WorkspaceContainerOptions = {}): Promise<CI.SourceChanges> {
    const command = gitSourceChangesCommand(comparison)
    if (!command) return { status: "unknown", reason: "unavailable" }
    // A read of committed objects; an action continuing in this workspace keeps ownership.
    if (!(this.container().running && await this.workingMutation())) await this.materialize("$source-changes", undefined, options)
    return parseGitSourceChanges(await this.run(containerShell(command, { ...options, loginShell: false }), cwd))
  }

  /** Read metadata only; never import or execute repository configuration. */
  async taskCachePaths(cwd: string, root = ".", options: WorkspaceContainerOptions = {}): Promise<ReadonlyArray<string>> {
    await this.materialize("$task-cache", undefined, options)
    const result = await this.run(["node", "-e", taskCacheProgram, cwd, root])
    // Cache discovery is optional, including on images without Node.
    if (result.exitCode !== 0) return []
    const paths: unknown = JSON.parse(result.stdout)
    if (!Array.isArray(paths) || paths.some(path => typeof path !== "string" || !path || path.startsWith("/") || path.split("/").includes(".."))) {
      throw Error("Invalid task cache paths")
    }
    return paths
  }

  async execute(
    command: string,
    cwd: string,
    stepId: string,
    revision?: ContainerSnapshotValue,
    cachePaths: ReadonlyArray<string> = [],
    cacheRoot = cwd,
    options: WorkspaceContainerOptions = {},
    processEnvironment?: Record<string, string>,
    bindings?: Record<string, string>,
  ): Promise<ContainerExecutionResult> {
    await this.materialize(stepId, revision, options)
    await this.markMutation(stepId, revision?.id)

    const paths = cachePaths.map((path) => {
      if (path.startsWith("/") || path.split("/").includes("..")) {
        throw new Error(`Cache path must be relative to the workspace: ${path}`)
      }

      return `${cacheRoot}/${path}`
    })
    const backups = paths.map((_, index) => `/tmp/effect-ci-cache/${index}`)

    for (const [index, path] of paths.entries()) {
      await this.run(["rm", "-rf", backups[index]!])
      const exists = await this.run(["test", "-e", path])

      if (exists.exitCode === 0) {
        await this.run(["mkdir", "-p", "/tmp/effect-ci-cache"])
        await this.run(["cp", "-a", path, backups[index]!])
      }
    }

    const result = await this.run(containerShell(command, options), cwd, options, true,
      { ...CIInternal.packageCacheEnvironment, ...processEnvironment }, bindings)

    for (const [index, path] of paths.entries()) {
      const exists = await this.run(["test", "-e", path])
      const backupExists = await this.run(["test", "-e", backups[index]!])

      if (exists.exitCode !== 0 && backupExists.exitCode === 0) {
        const parent = path.slice(0, path.lastIndexOf("/"))
        await this.run(["mkdir", "-p", parent])
        await this.run(["cp", "-a", backups[index]!, path])
      }

      await this.run(["rm", "-rf", backups[index]!])
    }

    return result
  }

  async readFile(
    path: string,
    cwd: string,
    stepId: string,
    revision?: ContainerSnapshotValue,
    options: WorkspaceContainerOptions = {},
  ): Promise<string | undefined> {
    if (path.startsWith("/") || path.split("/").includes("..")) {
      throw new Error(`Workspace path must be relative: ${path}`)
    }

    await this.materialize(stepId, revision, options)

    const exists = await this.run(["test", "-e", path], cwd)

    if (exists.exitCode !== 0) return undefined

    const response = await this.run(["cat", "--", path], cwd)

    if (response.exitCode !== 0) {
      throw new Error(response.stderr || response.stdout || `Could not read ${path}`)
    }

    return response.stdout
  }

  /** `readFile` for several, in one command of the Container. */
  private async readFiles(paths: ReadonlyArray<string>, cwd: string, stepId: string, revision?: ContainerSnapshotValue,
    options: WorkspaceContainerOptions = {}): Promise<ReadonlyArray<string | undefined>> {
    const wrong = paths.find(path => path.startsWith("/") || path.split("/").includes(".."))
    if (wrong !== undefined) throw new Error(`Workspace path must be relative: ${wrong}`)
    await this.materialize(stepId, revision, options)
    // No file knows the mark, so none can pass for two.
    const mark = crypto.randomUUID()
    const { exitCode, stdout, stderr } = await this.run(["/bin/sh", "-euc",
      'm=$1; shift; for p; do if [ -e "$p" ]; then printf "%s+" "$m"; cat -- "$p"; else printf "%s-" "$m"; fi; done', "sh", mark, ...paths], cwd)
    const read = stdout.split(mark).slice(1)
    if (exitCode !== 0 || read.length !== paths.length) throw new Error(stderr || `Could not read ${paths.join(", ")}`)
    return read.map(text => text.startsWith("+") ? text.slice(1) : undefined)
  }

  async exists(
    path: string,
    cwd: string,
    stepId: string,
    revision?: ContainerSnapshotValue,
    options: WorkspaceContainerOptions = {},
  ): Promise<boolean> {
    if (path.startsWith("/") || path.split("/").includes("..")) {
      throw new Error(`Workspace path must be relative: ${path}`)
    }

    await this.materialize(stepId, revision, options)

    const result = await this.run(["test", "-e", path], cwd)

    return result.exitCode === 0
  }

  async checkpoint(
    name: string,
    release = false,
    commit?: WorkspaceCommit,
  ): Promise<ContainerSnapshotValue> {
    // An action's final commit is immutable. If its acknowledgement was lost,
    // return that exact saved snapshot, never capture its ancestor on retry.
    const committed = commit ? await this.ctx.storage.get<CommittedWorkspace>(`committed:${name}`) : undefined
    if (committed) {
      if (committed.stepId !== commit!.stepId || committed.cwd !== commit!.cwd || committed.revisionId !== commit!.revision?.id) {
        throw new Error("Immutable workspace commit belongs to another action or input revision")
      }
      if (await this.workingMutation()) throw new Error("An immutable workspace commit cannot replace new uncheckpointed changes")
      await this.ctx.storage.put({ activeCheckpoint: committed.snapshot, liveRevision: null, workingMutation: null })
      if (this.container().running && (release || this.workingCheckpointId !== committed.snapshot.id || this.dirty)) {
        await this.container().destroy(`Recovering committed workspace ${committed.snapshot.id}`)
      }
      this.activeStepId = undefined
      this.dirty = false
      this.workingCheckpointId = committed.snapshot.id
      await this.releaseLineage(commit!.stepId)
      return snapshotValue(committed.snapshot)
    }
    if (commit && !await this.exists(".", commit.cwd, commit.stepId, commit.revision, commit.options)) {
      throw new Error("Cannot commit a missing workspace")
    }
    if (!this.container().running && await this.workingMutation()) {
      throw new Error(uncheckpointedContainerLost)
    }
    // Before the save: a long one must not be stopped halfway.
    await unheld(this.ctx.storage)
    const snapshot = await this.container().snapshotContainer({ name })
    // A run waiting for an approval restores its checkpoint when answered; the host deletes it then.
    await this.tookSnapshot(snapshot, awaitsApproval(name) ? { keepMs: 7 * snapshotKeepMs } : {})

    await this.ctx.storage.put({
      activeCheckpoint: snapshot,
      liveRevision: null,
      [`checkpoint:${name}`]: snapshot,
      ...(commit ? { [`committed:${name}`]: { snapshot, stepId: commit.stepId, cwd: commit.cwd, revisionId: commit.revision?.id } } : {}),
      workingMutation: null,
    })
    this.activeStepId = undefined
    this.dirty = false
    this.workingCheckpointId = snapshot.id
    if (commit) await this.releaseLineage(commit.stepId)

    if (release) {
      await this.container().destroy(`Releasing committed workspace ${snapshot.id}`)
    }

    return snapshotValue(snapshot)
  }

  /** Used only on a dedicated inspection object, never a business workspace. */
  async inspectOutput(snapshot: ContainerSnapshotValue, cwd: string, patterns: ReadonlyArray<string>, options: WorkspaceContainerOptions = {}): Promise<OutputManifest> {
    return this.ctx.blockConcurrencyWhile(async () => {
      if (await this.workingMutation()) throw Error("Output inspection cannot replace uncheckpointed work")
      try {
        await this.restore(snapshot, { ...(options.instance ? { instance: options.instance } : {}),
          entrypoint: ["sleep", "infinity"], loginShell: false, readyCommand: "/usr/bin/python3 -I -c pass" })
        return await readOutputManifest(patterns, command => this.run(command, cwd))
      } finally {
        if (this.container().running) await this.container().destroy("Releasing output inspection workspace")
      }
    })
  }

  async restore(
    snapshot: ContainerSnapshotValue,
    options: WorkspaceContainerOptions = {},
  ): Promise<void> {
    const container = this.container()

    await this.ctx.storage.put({ activeCheckpoint: snapshot, liveRevision: null, workingMutation: null })

    if (container.running) {
      await container.destroy(`Restoring workspace checkpoint ${snapshot.id}`)
    }

    container.start({
      containerSnapshot: snapshot,
      instance: options.instance ?? defaultInstance,
      entrypoint: [...(options.entrypoint ?? ["sleep", "infinity"])],
      enableInternet: true,
    })
    await this.waitUntilReady(options)
    await this.restoredSnapshot(snapshot)
    this.activeStepId = undefined
    this.dirty = false
    this.workingCheckpointId = snapshot.id
  }
}

/** The checkpoint of a check that waits for an approval (standalone-program.ts). */
const awaitsApproval = (checkpoint: string) => checkpoint.startsWith("awaiting approval")

export type WorkspaceSnapshots = "every-action" | "when-needed"

export interface RunnerOptions {
  /** The host's environment for one command of `stepId`: the host gives it only the secrets
   * it is `secrets` (the names the command was granted, CommandExecutionRequest.secrets). */
  readonly commandEnvironment?: (stepId: string, secrets: ReadonlyArray<string>) => Promise<Record<string, string>>
  /** Host-enrolled command-only compute: persist identity/results outside the
   * Workflow connection and poll using short read-only native checkpoints. */
  readonly durableCommands?: boolean
  readonly binding: DurableObjectNamespace
  readonly cache?: false | {
    readonly key: string
    readonly keyFiles: ReadonlyArray<string>
    readonly paths?: ReadonlyArray<string>
  }
  readonly container?: WorkspaceContainerOptions
  readonly repository: string
  readonly root?: string
  readonly reuseWorkspace?: boolean
  /** "when-needed" (default) keeps a serial run in one live container like a
   * GitHub job: it snapshots only an action whose workspace several later
   * actions consume (from the run's plan), a fork, an output inspection, or a
   * changed environment (lockfiles/toolchain). A lost container fails the run.
   * When an image provides the environment (`container.image` and no workspace
   * cache), the checkout is never snapshotted: a check that forks from it starts
   * a fresh Container from the run's image and checks the commit out itself.
   * "every-action" snapshots after each action so a lost container resumes. */
  readonly workspaceSnapshots?: WorkspaceSnapshots
  readonly revision: string
  readonly step: WorkflowStep
  readonly targetDirectory?: string
  readonly token?: string | (() => Promise<string>)
  /** Host-only credential lifetime; the callback encloses just clone/fetch.
   * Never journal its token or expose it to project commands. */
  readonly withCheckoutToken?: (checkout: (token: string | undefined) => Promise<void>) => Promise<void>
  readonly workspaceId: string
  /** Supersede per check, by inputs, on this run's branch (branch-supersede.ts). Each check runs
   * traced in its Container's Durable Object, launched by event (`checkEvents`, required with this);
   * `planWorkspaceFanout` hands the run's commit to the branch. */
  readonly supersede?: SupersedeOptions
  /** Event-driven commands (check-launch.ts): each command (without `CI.env` secrets, except a
   * check's) is launched in its Container's Durable Object, which sends the result to this Workflow
   * instance; the run waits on `step.waitForEvent` instead of holding an RPC or polling. `context`
   * describes the run to the Object's `checkSupersede`. */
  readonly checkEvents?: { readonly instanceId: string; readonly context?: unknown
    /** What ran inside a step's command and why it ran, for people only: the event's own payload isn't in the run's events. */
    readonly ran?: (stepId: string, what: CommandRan) => void }
  /** A host-wide cap on Containers (COST-GUARD): before a step's first event-driven launch, its
   * run asks for a slot. Refused, the run waits on `eventType(stepId)`, which the host sends when
   * a slot frees: no poll, no failure. The host frees the slot when the step ends; a step that
   * waits for an approval gives its own back (`release`) and asks again, as its next `turn`. */
  readonly containerSlots?: {
    readonly acquire: (stepId: string, turn: number) => Promise<boolean>
    readonly release: (stepId: string) => Promise<void>
    readonly eventType: (stepId: string, turn: number) => string
  }
}

export interface Runner {
  readonly outputs: {
    /** Observe an immutable result; this never creates a new business snapshot. */
    readonly inspect: (workspace: CI.Workspace, patterns: ReadonlyArray<string>) => Effect.Effect<{ snapshot: RunnerWorkspaceResult; manifest: OutputManifest }, unknown>
    readonly read: (snapshot: RunnerWorkspaceResult, patterns: ReadonlyArray<string>) => Effect.Effect<OutputManifest, unknown>
  }
  readonly actionExecutor: CI.ActionExecutor
  readonly executor: CI.CommandExecutor
  readonly fileSystem: CI.WorkspaceFileSystem
  readonly persistence: CI.WorkspacePersistence
  readonly source: CI.SourceService
  /** Producers to snapshot (see workspaceFanout); null snapshots every action. */
  readonly planned: (fanout: ReadonlyArray<string> | null) => void
  /** Per-check supersession on this run's branch, when configured. */
  readonly supersede?: SupersedeOptions
  /** The actions supersession applies to: the ones nothing else consumes. */
  readonly plannedChecks: (stepIds: ReadonlyArray<string>) => void
}

/** Plan the workflow (no commands, no containers) once per run, journaled, and
 * hand the runner its snapshot producers. A plan that fails snapshots everything. */
export const planWorkspaceFanout = async <A>(
  runner: Runner, step: WorkflowStep, definition: CI.Workflow<A>, event: CI.RunOptions["event"],
): Promise<void> => {
  const plan = () => Effect.runPromise(CI.run(definition, {
    mode: "plan", output: "silent", ci: true, env: "cloudflare",
    ...(event ? { event } : {}),
    source: { checkout: Effect.succeed(CI.Workspace.local("/plan")) },
  })).then(({ plan }) => plan)
  const lineage = async () => {
    try {
      const planned = await plan()
      const consumed = new Set(planned.nodes.flatMap(node => node.dependencies))
      return { fanout: [...workspaceFanoutOf(planned)], checks: planned.nodes.filter(node => !consumed.has(node.id)).map(node => node.id) }
    } catch { return { fanout: null, checks: [] } }
  }
  // Supersession: hand this commit to the branch (a check in flight there sees the head move),
  // and supersede only checks, the actions nothing else consumes. One step for both: the run's
  // checks wait on it.
  const supersede = runner.supersede
  const reference = runner.source.reference
  const { fanout, checks } = supersede && reference?.kind === "git"
    ? await step.do("supersede:start", async () => (await Promise.all([lineage(), supersede.coordinator.push(reference.revision)]))[0])
    : await step.do("workspace-lineage:plan", lineage)
  runner.planned(fanout)
  if (supersede && reference?.kind === "git") runner.plannedChecks(checks)
}

export interface WorkflowParameters {
  readonly repository: string
  readonly revision: string
  /**
   * The provider's triggering event, by its name (such as GitHub's `push`); the
   * run sees it as a `CI.Event`. Source identity always comes from repository/revision.
   */
  readonly event?: {
    readonly type: string
    readonly provider?: CI.EventProvider
    readonly ref?: string
    readonly payload?: unknown
    readonly comparison?: CI.SourceComparison
  }
}

export interface WorkflowEnvironment {
  /**
   * An explicit cross-Worker binding. Same-Worker entrypoints use
   * `ctx.exports.WorkspaceContainer` instead.
   */
  readonly Workspace?: DurableObjectNamespace
}

export interface WorkflowEntrypointOptions<Environment extends WorkflowEnvironment = WorkflowEnvironment, Parameters extends WorkflowParameters = WorkflowParameters> {
  readonly scheduled?: WorkflowSchedule<Environment>
  readonly durableCommands?: boolean
  /** Event-driven commands (`RunnerOptions.checkEvents`): the run's parameters are the context
   * its Container's Durable Object builds the check's supersession from. */
  readonly checkEvents?: boolean
  /** What ran inside a step's command, and why it ran (`RunnerOptions.checkEvents.ran`). */
  readonly commandRan?: (parameters: Parameters, stepId: string, what: CommandRan) => void
  /** A host-wide Container cap (`RunnerOptions.containerSlots`), for this run. */
  readonly containerSlots?: (environment: Environment, context: {
    readonly exports: unknown; readonly instanceId: string; readonly parameters: Parameters
  }) => RunnerOptions["containerSlots"]
  /** Host-only checkout credential (an Artifacts read token, say), as `RunnerOptions.withCheckoutToken`. */
  readonly checkout?: (environment: Environment, parameters: Parameters) => RunnerOptions["withCheckoutToken"]
  /** Supersede per check, by inputs, on the run's branch (`branchSupersede`). A run's branch is its
   * `event.ref`; a new commit's run hands its commit to the run in flight on that branch. */
  readonly supersede?: (environment: Environment, context: {
    readonly exports: unknown
    readonly parameters: Parameters
  }) => SupersedeOptions | undefined | Promise<SupersedeOptions | undefined>
  /** Record the actual CI attempt, including successful outputs on failure.
   * Host-only persistence is authoritative; this does not authorize result reuse. */
  readonly onAttempt?: HostAttemptHandler<Environment, Parameters>
  readonly cache?: CI.WorkspaceCachePolicy | false
  readonly container?: WorkspaceContainerOptions
  readonly reuseWorkspace?: boolean
  readonly workspaceSnapshots?: WorkspaceSnapshots
  /** Project directory within the checked-out repository. */
  readonly root?: string
  readonly secrets?: (environment: Environment) => CI.SecretResolver
  readonly checkCache?: (environment: Environment, context: { readonly runner: Runner }) => CI.CheckCache
  readonly stepResultCache?: (environment: Environment, context: { readonly runner: Runner }) => CI.StepResultCache
  readonly workspaceChanges?: (environment: Environment, context: {
    readonly runner: Runner
    readonly exports: unknown
    readonly instanceId: string
    readonly parameters: Parameters
  }) => CI.WorkspaceChangeProvider
}

/** The Container Object an action forked from the run's workspace runs in: one per action. */
export const forkedWorkspaceName = (workspaceId: string, stepId: string) => `${workspaceId}:step=${stepId}`

/** A step's own Container: the run's, with the memory the step asked for. */
const containerWithMemory = <O extends WorkspaceContainerOptions | undefined>(container: O, memory: number | undefined): O | WorkspaceContainerOptions =>
  memory === undefined ? container : { ...container, instance: withMemory(container?.instance ?? defaultInstance, memory) }

/** The options a Container started from, to tell whether another start would be the same. */
const startedFrom = (options: WorkspaceContainerOptions) => JSON.stringify(options)
/** What a checkout was made from: all but its token. */
const checkedOutFrom = ([revisionId, repository, revision, targetDirectory = defaultTargetDirectory, options = {}]: ForkCheckout) =>
  JSON.stringify([revisionId, repository, revision, targetDirectory, startedFrom(options)])

/** The Container of a run's check before the run asks for it, as the run would start it. */
export const checkAhead = (binding: { getByName(name: string): unknown }, { workspaceId, repository, revision, stepId, container, size, keepMs }: {
  readonly workspaceId: string; readonly repository: string; readonly revision: string; readonly stepId: string
  readonly container: WorkspaceContainerOptions; readonly size?: CI.ContainerSize; readonly keepMs: number }) => {
  const object = binding.getByName(forkedWorkspaceName(workspaceId, stepId)) as WorkspaceContainerStub
  const id = `${runCheckoutId}${revision}`, options = containerWithMemory(container, size && CIInternal.memoryMib(size.memory))
  return {
    start: () => object.startAhead(id, repository, revision, options, keepMs),
    checkout: (token: string | undefined) => object.checkoutAhead(id, repository, revision, undefined, options, token),
    stop: (reason: string) => object.stopAhead(reason),
  }
}

/** Wakes the Object of a run's check, with no Container (`wake`). */
export const wakeCheck = (binding: { getByName(name: string): unknown }, workspaceId: string, stepId: string): Promise<void> =>
  (binding.getByName(forkedWorkspaceName(workspaceId, stepId)) as WorkspaceContainerStub).wake()

export const makeRunner = (options: RunnerOptions): Runner => {
  if (options.commandEnvironment && options.durableCommands) throw new Error("Ephemeral workload credentials cannot be recorded in durable commands")
  // A check supersedes in its Container's Object, which hears its branch's events: nothing polls.
  if (options.supersede && !options.checkEvents) throw new Error("Supersession needs event-driven checks (checkEvents)")
  let sourceSequence = 0
  let outputSequence = 0
  const activeBodies = new Set<string>()
  const fileSequences = new Map<string, number>()
  const commandSequences = new Map<string, number>()
  const recordedCommands = new Set<string>()
  const launchSequences = new Map<string, number>()
  /** Each step's commands that ran by event, in order: a relaunch in a fresh Container runs them again first. */
  const launched = new Map<string, Array<{ readonly command: string; readonly bound?: Record<string, string>; readonly before?: CI.CommandBefore }>>()
  const bodyOperation = <A>(stepId: string, name: string, operation: () => Promise<A>): Promise<A> =>
    activeBodies.has(stepId) ? operation() : options.step.do(name, operation as () => Promise<any>) as Promise<A>
  const fileOperation = <A>(stepId: string, kind: "read" | "exists", operation: () => Promise<A>): Promise<A> => {
    if (activeBodies.has(stepId)) return operation()
    const sequence = (fileSequences.get(stepId) ?? 0) + 1
    fileSequences.set(stepId, sequence)
    // A path is not an observation identity: inputs and mutable contents may
    // differ between calls. Tuple ordinals also avoid lossy path sanitization.
    return options.step.do(`file:${JSON.stringify([stepId, sequence, kind])}`, operation as () => Promise<any>) as Promise<A>
  }
  const executeCommand = makeCommandStepExecutor(options.step)
  // Each step's own Container size: the run's, with the memory the step asked for (`CI.container`). Known before the step reads a file or runs a command (`prepareStep`).
  const stepMemory = new Map<string, number>()
  const memoryHint = (stepId: string) => {
    const mib = instanceMemoryMib(stepContainer(stepId)?.instance ?? defaultInstance)
    return `The step's Container (${mib / 1024} GiB) ran out of memory. Give step ${stepId} more: .pipe(Effect.provide(CI.container({ memory: "${Math.min(12, Math.ceil(mib / 1024) * 2)} GiB" })))`
  }
  /** A command killed for want of memory says how to give its step more. No retry: it would be killed again. */
  const killed = <R extends CI.CommandExecutionResult & { readonly outOfMemory?: true }>(stepId: string, result: R): R =>
    result.outOfMemory ? { ...result, stderr: `${result.stderr}\n${memoryHint(stepId)}\n` } : result
  const stepContainer = (stepId: string) => containerWithMemory(options.container, stepMemory.get(stepId))
  const primaryName = options.workspaceId
  const primary = options.binding.getByName(primaryName) as unknown as WorkspaceContainerStub
  let fanout: ReadonlyArray<string> | null | undefined
  let checks: ReadonlySet<string> = new Set()
  // One route per action: a serial action continues in the run's live workspace
  // (GitHub's one-workspace job); only a parallel consumer forks from the snapshot.
  const routes = new Map<string, Promise<string>>()
  // Steps that hold (or waited for) a Container slot this run (`containerSlots`).
  const slotted = new Set<string>()
  // How many times each step asked for one: once, and once more after each approval it waited for.
  const slotTurns = new Map<string, number>()
  const containerFor = async (
    stepId: string,
    workspace?: CI.Workspace,
  ): Promise<WorkspaceContainerStub> => {
    const revision = workspace?.revision?.value as ContainerSnapshotValue | undefined
    if (!revision) return options.binding.getByName(primaryName) as unknown as WorkspaceContainerStub
    let route = routes.get(stepId)
    if (!route) {
      route = (revision.id.startsWith(runCheckoutId) ? Promise.resolve(false)
        : Promise.resolve().then(() => primary.claimLineage(stepId, revision.id)).catch(() => false))
        .then(claimed => claimed ? primaryName : forkedWorkspaceName(options.workspaceId, stepId))
      routes.set(stepId, route)
    }
    // A fresh stub per call, so reconciliation never reuses a broken connection.
    return options.binding.getByName(await route) as unknown as WorkspaceContainerStub
  }
  // A live revision exists only in the primary container. A fork gets an
  // on-demand snapshot of it, taken once and journaled for replay.
  const realized = new Map<string, Promise<ContainerSnapshotValue>>()
  const inputRevision = async (stepId: string, workspace?: CI.Workspace): Promise<ContainerSnapshotValue | undefined> => {
    const revision = workspace?.revision?.value as ContainerSnapshotValue | undefined
    // A fork of the unchanged checkout checks out for itself (forkFrom): no snapshot.
    if (!isLive(revision) || revision!.checkout || await routes.get(stepId) === primaryName) return revision
    let snapshot = realized.get(revision!.id)
    if (!snapshot) {
      snapshot = bodyOperation(stepId, `${stepId}:realize`, () => primary.realizeLive(revision!.id))
      realized.set(revision!.id, snapshot)
    }
    return snapshot
  }
  const snapshotEveryAction = options.workspaceSnapshots === "every-action" || options.reuseWorkspace === false
  // Actions that ran a command: their workspace is no longer the plain checkout.
  const changed = new Set<string>()
  // Whether this run checked its commit out (a workspace may come from elsewhere).
  let checkedOut = false
  const checkoutToken = async <A>(perform: (token: string | undefined) => Promise<A>): Promise<A | undefined> => {
    let result: A | undefined
    const checkout = async (token: string | undefined) => { result = await perform(token) }
    await (options.withCheckoutToken ? options.withCheckoutToken(checkout)
      : checkout(typeof options.token === "function" ? await options.token() : options.token))
    return result
  }
  /** Before a fork of the plain checkout runs anything: its own fresh checkout,
   * in the run's image. Called inside the journaled operation that needs it. */
  const forkFrom = async (stepId: string, container: WorkspaceContainerStub, input?: ContainerSnapshotValue) => {
    if (!input?.checkout || await routes.get(stepId) === primaryName || await container.hasForkCheckout(input.id, options.repository, options.revision, targetDirectory, stepContainer(stepId))) return
    await checkoutToken(token => container.checkoutFork(input.id, options.repository, options.revision, targetDirectory, stepContainer(stepId), token))
  }
  /** A host-wide Container cap: the step waits for a slot before its Container first starts. `start`: what starts it, in the
   * step that got the slot (one step of the run takes ~80 ms). Says whether it did. */
  const slot = async (stepId: string, start?: { readonly name: string; readonly run: () => Promise<unknown> }): Promise<boolean> => {
    if (!options.containerSlots || slotted.has(stepId)) return false
    slotted.add(stepId)
    const slots = options.containerSlots
    const turn = (slotTurns.get(stepId) ?? 0) + 1
    slotTurns.set(stepId, turn)
    const at = `slot:${JSON.stringify(stepId)}${turn > 1 ? `#${turn}` : ""}`
    const got = await options.step.do(start?.name ?? at, async () => {
      const free = await slots.acquire(stepId, turn)
      if (free) await start?.run()
      return free
    })
    // A run from before an update of the host has a start step that said nothing: it did start.
    if (got === false) await options.step.waitForEvent(`${at}:granted`, { type: slots.eventType(stepId, turn), timeout: "24 hours" })
    return got !== false && start !== undefined
  }
  /** A step saved its workspace to wait for an answer, which may take days: its Container stops, and only
   * then is its slot another check's. `restore` asks for a slot again. Journaled: a replay after the
   * answer must not stop the Container the step continues in. */
  const pause = async (stepId: string, container: WorkspaceContainerStub) => {
    const slots = options.containerSlots
    if (!slots || !slotted.has(stepId) || activeBodies.has(stepId)) return
    await options.step.do(`pause:${JSON.stringify(stepId)}#${slotTurns.get(stepId)}`, async () => {
      await container.interrupt("Waiting for an approval")
      await slots.release(stepId)
      // Not stopped or not told: it keeps its slot, and is asked for one all the same.
    }).catch(error => console.warn("[workspace] waits for an approval in its slot", { stepId, error: String(error) }))
    slotted.delete(stepId)
  }
  /** The fork's Container start as a step of its own (`start:"<step>"`), before the step's first
   * operation, so a run shows its starts apart from its checkouts. */
  const forkStarts = new Set<string>()
  const startFork = async (stepId: string, container: WorkspaceContainerStub, input?: ContainerSnapshotValue) => {
    if (!options.checkEvents || !input?.checkout || activeBodies.has(stepId) || forkStarts.has(stepId) || await routes.get(stepId) === primaryName) return
    forkStarts.add(stepId)
    const start = { name: `start:${JSON.stringify(stepId)}`, run: () => container.startFork(input.id, options.repository, options.revision, stepContainer(stepId)) }
    if (!await slot(stepId, start)) await options.step.do(start.name, start.run)
  }
  // Whether this run's prepared environment differs from the cached one.
  let saveEnvironment = true
  let environmentFingerprint: string | undefined
  let cache: WorkspaceContainerStub | undefined
  let cachePolicy = options.cache === false ? undefined : options.cache
  // An image provides the environment: the runner names one, and no workspace
  // cache is configured to restore on top of it.
  const imageEnvironment = cachePolicy === undefined && options.container?.image !== undefined
  const targetDirectory = options.targetDirectory ?? defaultTargetDirectory
  const checkout = (cachePaths?: ReadonlyArray<string>) => checkoutToken(token => primary.checkout(
    options.repository, options.revision, targetDirectory, options.container, token, cachePaths,
  ))

  const runner: Runner = {
    outputs: {
      inspect: (workspace, patterns) => Effect.gen(function* () {
        if (workspace.kind !== "remote" || workspace.id !== options.workspaceId || workspace.revision?.provider !== "cloudflare-container")
          return yield* Effect.fail(Error("Output comparison requires this run's immutable Cloudflare workspace"))
        const value = workspace.revision.value as ContainerSnapshotValue
        // An immutable record needs a real snapshot; take one of a live revision once.
        const immutable = isLive(value) ? yield* Effect.tryPromise({ try: () =>
          options.step.do(`outputs:realize:${value.id}`, () => primary.realizeLive(value.id)), catch: RunnerOperationError.from }) : value
        const snapshot: RunnerWorkspaceResult = { kind: "workspace", provider: "cloudflare-container", cwd: workspace.cwd,
          snapshot: immutable }
        return { snapshot, manifest: yield* runner.outputs.read(snapshot, patterns) }
      }),
      read: (value, patterns) => Effect.tryPromise({
        try: async () => {
          if (value?.kind !== "workspace" || value.provider !== "cloudflare-container" ||
            !(value.cwd === targetDirectory || value.cwd.startsWith(targetDirectory + "/")) ||
            value.cwd.split("/").some(part => part === "." || part === "..") || /[\x00-\x1f]/.test(value.cwd) ||
            typeof value.snapshot?.id !== "string" || !value.snapshot.id || value.snapshot.id.length > 1024 ||
            !Number.isSafeInteger(value.snapshot.size) || value.snapshot.size < 0) throw Error("Invalid output snapshot")
          const reader = options.binding.getByName(`${options.workspaceId}:outputs=${++outputSequence}`) as unknown as WorkspaceContainerStub
          return reader.inspectOutput(value.snapshot, value.cwd, patterns, options.container)
        }, catch: RunnerOperationError.from,
      }),
    },
    actionExecutor: makeActionExecutor(options.step, activeBodies),
    planned: producers => { if (!snapshotEveryAction) fanout = producers },
    ...(options.supersede ? { supersede: options.supersede } : {}),
    plannedChecks: stepIds => { checks = new Set(stepIds) },
    source: {
      changes: comparison => Effect.gen(function* () {
        if (!comparison) return { status: "unknown", reason: "no-baseline" } as const
        const workspace = yield* runner.source.checkout
        return yield* Effect.tryPromise({
          try: () => options.step.do(`source-changes:${++sourceSequence}`, { timeout: "30 seconds", retries: { limit: 0, delay: "1 second", backoff: "constant" } }, () =>
            primary.sourceChanges({ ...comparison, head: comparison.head ?? options.revision }, workspace.cwd, options.container)),
          catch: RunnerOperationError.from,
        })
      }),
      checkout: Effect.tryPromise({
        try: async () => {
          // Source-keyed caches must read this run's files before choosing a cache.
          // Otherwise the cache is the project's prepared environment (tools,
          // dependency stores, previous outputs): restore it first, then check out
          // once into it, like a warm runner. Install reconciles a changed lockfile.
          const sourceFirst = (cachePolicy?.keyFiles.length ?? 0) > 0
          const discoverPaths = cachePolicy?.paths === undefined
          if (cachePolicy) {
            if (sourceFirst) {
              // Read inputs from this run's source, never from a previous cache snapshot.
              await options.step.do("workspace-cache:source", async () => {
                await checkout()
              })
              if (cachePolicy.paths === undefined) {
                cachePolicy = { ...cachePolicy,
                  paths: await options.step.do("workspace-cache:paths", () =>
                    primary.taskCachePaths(targetDirectory, options.root, options.container)),
                }
              }
            }
            const identity = await options.step.do(sourceFirst ? "workspace-cache:identity" : "workspace-cache:environment", async () => {
              const image = await primary.getImageIdentity(options.container)
              if (!image) return undefined
              const files: Array<readonly [string, string | undefined]> = []
              for (const path of cachePolicy!.keyFiles) {
                // Validate before handing any path to the filesystem RPC.
                await cacheIdentity({ repository: options.repository, key: "validate", paths: [], container: null, files: [[path, undefined]] })
                files.push([path, await primary.readFile(path, targetDirectory, "workspace-cache:source", undefined, options.container)])
              }
              return cacheIdentity({
                repository: options.repository,
                // Without source-read inputs, the project root separates projects sharing a repository.
                key: sourceFirst ? cachePolicy!.key : JSON.stringify([cachePolicy!.key, options.root ?? "."]),
                paths: cachePolicy!.paths ?? [],
                container: { ...options.container, image },
                files,
              })
            })
            // Native replay may return an identity journaled by an older host.
            // Never reopen its alias-only namespace after this policy upgrade.
            if (identity?.startsWith("cache:v3:")) {
              cache = options.binding.getByName(identity) as unknown as WorkspaceContainerStub
            }
          }
          if (!snapshotEveryAction) saveEnvironment = sourceFirst && cache !== undefined
          let restored = false
          if (cache) {
            const snapshot = await options.step.do("workspace-cache:restore", () =>
              cache!.getCachedSnapshot("latest"))

            if (snapshot) {
              restored = true
              await options.step.do("workspace-cache:materialize", () =>
                primary.restore(snapshot, options.container))
            }
          }

          // Keep the previous run's declared cache paths through the clean; this
          // run's own paths are read from its source right after checkout.
          const keepPaths = cachePolicy && !sourceFirst && discoverPaths
            ? await options.step.do("workspace-cache:previous-paths", () =>
                primary.taskCachePaths(targetDirectory, options.root, options.container))
            : cachePolicy?.paths
          await options.step.do("checkout", async () => ({ spans: await checkout(keepPaths) ?? [] }))
          if (cachePolicy && !sourceFirst && discoverPaths) {
            cachePolicy = { ...cachePolicy,
              paths: await options.step.do("workspace-cache:paths", () =>
                primary.taskCachePaths(targetDirectory, options.root, options.container)),
            }
          }
          // Like a lockfile-keyed cache: reuse the prepared environment until its
          // dependency/toolchain inputs change, and only then save it again.
          if (cache && !sourceFirst && !snapshotEveryAction) {
            const [current, saved] = await options.step.do("workspace-cache:fingerprint", async () => {
              try {
                return [await primary.environmentFingerprint(targetDirectory, options.container),
                  await cache!.getCachedFingerprint() ?? null] as const
              } catch { return [null, null] as const }
            })
            if (current) environmentFingerprint = current
            saveEnvironment = !restored || !current || current !== saved
          }

          const cwd = options.root
            ? `${targetDirectory}/${options.root}`
            : targetDirectory
          checkedOut = true

          return CI.Workspace.remote(options.workspaceId, cwd)
        },
        catch: RunnerOperationError.from,
      }),
      reference: {
        kind: "git",
        repository: options.repository,
        revision: options.revision,
      },
    },
    executor: {
      handlesStepOptions: true,
      supportsEnv: true,
      runsBefore: stepId => !!options.checkEvents && !activeBodies.has(stepId),
      prepareStep: (stepId, size) => {
        if (size === undefined) stepMemory.delete(stepId)
        else stepMemory.set(stepId, CIInternal.memoryMib(size.memory))
      },
      execute: ({ before, bindings, command, commandIndex, declared, onOutput, options: stepOptions, secrets = [], answers, shown, stepId, workspace }) => Effect.tryPromise({
        try: async () => {
          if (workspace.kind !== "remote" || workspace.id !== options.workspaceId) {
            throw new Error(`Workspace ${workspace.cwd} does not belong to this Container`)
          }

          const revision = workspace.revision
          if (revision && revision.provider !== "cloudflare-container") {
            throw new Error(`Cannot materialize ${revision.provider} with Cloudflare`)
          }

          changed.add(stepId)
          // Plain variables go with the command's text, so a new value is another command.
          const given = Object.entries(declared ?? {}).map(([name, value]) => `export ${name}='${value.replaceAll("'", `'\\''`)}'\n`).join("") + command
          const bound = bindings && Object.fromEntries(Array.from(bindings, ([key, value]) => [key, Redacted.value(value)]))
          const container = await containerFor(stepId, workspace)
          const input = await inputRevision(stepId, workspace)
          // A check in a retried or timed action runs inside its step body, where a run can't wait
          // for an event: it runs as is, unsuperseded.
          const supersede = !activeBodies.has(stepId) &&
            (options.supersede?.check ? options.supersede.check(stepId, command) : checks.has(stepId))
            ? options.supersede : undefined
          if (options.durableCommands && !supersede && !activeBodies.has(stepId) && (stepOptions.retries?.limit ?? 0) === 0) {
            const sequence = commandIndex ?? (commandSequences.get(stepId) ?? 0) + 1
            commandSequences.set(stepId, sequence)
            const id = JSON.stringify(bound ? [stepId, sequence, Object.keys(bound).sort()] : [stepId, sequence])
            const args: RecordedCommandArgs = [given, workspace.cwd, stepId,
              input, cachePolicy?.paths, targetDirectory, stepContainer(stepId)]
            const recorded = await executeRecordedCommandStep(options.step,
              { command, stepId, workspace, options: stepOptions, sensitive: !!bound }, `command:${id}`, {
                launch: async () => {
                  const container = await containerFor(stepId, workspace)
                  await forkFrom(stepId, container, input)
                  return container.launchRecordedCommand(id, args, bound)
                },
                result: async () => (await containerFor(stepId, workspace)).recordedCommandResult(id, args),
              })
            if (recorded) {
              recordedCommands.add(stepId)
              if (recorded.stdout) onOutput("stdout", recorded.stdout)
              if (recorded.stderr) onOutput("stderr", recorded.stderr)
              return recorded
            }
          }
          // A check always launches by event, its `CI.env` bindings with it (redacted from its output).
          if (options.checkEvents && (supersede || !bound) && !activeBodies.has(stepId)) {
            const events = options.checkEvents
            const sequence = commandIndex ?? (launchSequences.get(stepId) ?? 0) + 1
            launchSequences.set(stepId, sequence)
            const name = `command:${JSON.stringify([stepId, sequence])}`
            /** One launch, by event: its outcome, or why there is none. */
            const launch = async (at: string, text: string, sup: typeof supersede, env: Record<string, string> | undefined, first: CI.CommandBefore | undefined): Promise<CheckOutcome> => {
              // The id is journaled first, so a retried launch (a lost acknowledgement) is the same launch.
              const id = await options.step.do(`${at}:id`, async () => checkLaunchId())
              await options.step.do(`${at}:launch`, { retries: { limit: 2, delay: "1 second" } }, async () => {
                const environment = await options.commandEnvironment?.(stepId, secrets)
                // It never gets the command's secrets or bindings.
                const own = first && secrets.length ? await options.commandEnvironment?.(stepId, []) : environment
                // Sealed here, from the same host environment as the command's own.
                const variables = sup && await sealedVariables(sup, secrets, answers)
                const target = await containerFor(stepId, workspace)
                await forkFrom(stepId, target, input)
                const spans = await target.launchCheck({ id, instance: events.instanceId, command: text, cwd: workspace.cwd, stepId, root: targetDirectory,
                  ...(first ? { before: { command: first.command, cwd: first.workspace.cwd, environment: own } } : {}),
                  ...(sup ? { supersede: { run: options.workspaceId, commit: options.revision, variables, context: events.context ?? null } } : {}) },
                  input, cachePolicy?.paths, stepContainer(stepId), environment, env)
                return { exec: execLine(command) ?? shownLine(shown ?? command, CI.scrubSecrets), spans: spans ?? [] }
              })
              try {
                const { payload } = await options.step.waitForEvent<CheckOutcome>(`${at}:result`,
                  { type: checkEventType(id), timeout: stepOptions.timeout ?? "1 hour" })
                if ("exitCode" in payload) {
                  const notes = CIInternal.placeholderNotes(`${payload.stdout}\n${payload.stderr}`)
                  if (payload.calls || payload.because || payload.before || notes.length) events.ran?.(stepId, { ...payload, ...(payload.before ? { calls: [payload.before.span, ...(payload.calls ?? [])] } : {}), ...(notes.length ? { notes } : {}) })
                }
                return payload
              } catch {
                await options.step.do(`${at}:timed out`, () => containerFor(stepId, workspace).then(c => c.interrupt("Timed out")).catch(() => undefined))
                throw new CIInternal.CommandExecutionError(stepId, command, workspace.cwd)
              }
            }
            await startFork(stepId, container, input)
            await slot(stepId)
            // A platform fault (a deploy or reset restarts the Object, its Container is gone) loses a
            // launch's result, never the check's: it launches again in a fresh Container, the step's
            // earlier commands first. Only a command's own exit fails it (models/events.tla.ts).
            const earlier = launched.get(stepId) ?? []
            // It may have shipped something before its result was lost: an operator or the next push decides, never a second run.
            const once = secrets.length > 0 || !!bound || [...earlier.map(before => before.command), given].some(text => text.includes(CIInternal.alwaysCheckMarker) || text.includes(CIInternal.approvedRequestPrefix))
            let outcome = await launch(name, given, supersede, bound, before)
            // Only a forked check's Container can start fresh: the run's own primary holds its state.
            const route = "error" in outcome ? await routes.get(stepId) : undefined
            const fork = route !== undefined && route !== primaryName
            for (let attempt = 2; fork && "error" in outcome && !outcome.outOfMemory && (!once || outcome.neverStarted && !earlier.length) && attempt <= platformAttempts; attempt++) {
              const at = `${name}#${attempt}`
              onOutput("stderr", `effect-ci: ${outcome.reason ?? lostResult}. Running it again in a new Container (${attempt} of ${platformAttempts})\n`)
              await options.step.do(`${at}:fresh`, () => containerFor(stepId, workspace).then(c => c.interrupt("Lost to a platform fault: launching again")).catch(() => undefined))
              let replayed: CheckOutcome | undefined
              for (const [index, command] of earlier.entries()) {
                replayed = await launch(`${at}:before:${index}`, command.command, undefined, command.bound, command.before)
                if ("error" in replayed || replayed.exitCode !== 0) break
                replayed = undefined
              }
              outcome = replayed && "exitCode" in replayed
                // An earlier command that passed before fails now: that is its own result, not a fault.
                ? { exitCode: replayed.exitCode, stdout: replayed.stdout, stderr: replayed.stderr, ...(replayed.before ? { before: replayed.before } : {}) }
                : replayed ?? await launch(at, given, supersede, bound, before)
            }
            launched.set(stepId, [...earlier, { command: given, ...(bound ? { bound } : {}), ...(before ? { before } : {}) }])
            if ("error" in outcome) throw new CIInternal.CommandExecutionError(stepId, command, workspace.cwd,
              outcome.outOfMemory ? memoryHint(stepId) : `${outcome.reason ?? lostResult}${once && !outcome.neverStarted ? ". It has secrets, or runs whatever changed, so it wasn't run again: it may have done some of its work" : fork && !(once && earlier.length) ? `, ${platformAttempts} times in a row` : ""}`)
            const result = killed(stepId, { exitCode: outcome.exitCode, stdout: outcome.stdout, stderr: outcome.stderr, ...(outcome.outOfMemory ? { outOfMemory: true as const } : {}) })
            const ran = outcome.before
            if (before && ran?.failed) throw nativeCommandError(commandFailure({ stepId, ...before }, result))
            if (before && ran) {
              if (ran.stdout) onOutput("stdout", ran.stdout)
              if (ran.stderr) onOutput("stderr", ran.stderr)
              before.printed?.(ran)
            }
            // Its output in the error: the run's error and `git push` show what failed, not only the exit code.
            if (result.exitCode !== 0) throw nativeCommandError(commandFailure({ stepId, command, workspace }, result))
            if (result.stdout) onOutput("stdout", result.stdout)
            if (result.stderr) onOutput("stderr", result.stderr)
            return result
          }
          const environment = await options.commandEnvironment?.(stepId, secrets)
          const run = (text: string) => container.execute(
            text, workspace.cwd, stepId,
            input,
            cachePolicy?.paths, targetDirectory, stepContainer(stepId), environment,
            bound,
          )
          const execute = async () => {
            try {
              await forkFrom(stepId, container, input)
              return killed(stepId, await run(given))
            } catch {
              // Redact the host cause before crossing any native checkpoint.
              throw new CIInternal.CommandExecutionError(stepId, command, workspace.cwd)
            }
          }
          const result = activeBodies.has(stepId) ? await execute() : await executeCommand(
            { command, ...(commandIndex === undefined ? {} : { commandIndex }), stepId, workspace, options: stepOptions, sensitive: !!bound },
            execute,
          )
          if (result.exitCode !== 0) throw commandFailure({ stepId, command, workspace }, result)

          if (result.stdout) onOutput("stdout", result.stdout)
          if (result.stderr) onOutput("stderr", result.stderr)

          return result
        },
        catch: (error) => error instanceof CI.CommandError || error instanceof CIInternal.CommandCheckpointError || error instanceof CIInternal.CommandExecutionError
          ? error
          // RPC/setup/output failures do not establish a child process exit.
          // Do not copy arbitrary provider causes (which may contain secrets).
          : new CIInternal.CommandExecutionError(stepId, command, workspace.cwd),
      }),
    },
    fileSystem: {
      exists: (workspace, path, stepId) => Effect.tryPromise({
        try: async () => {
          if (workspace.kind !== "remote" || workspace.id !== options.workspaceId) {
            throw new Error(`Workspace ${workspace.cwd} does not belong to this Container`)
          }

          const revision = workspace.revision
          if (revision && revision.provider !== "cloudflare-container") {
            throw new Error(`Cannot materialize ${revision.provider} with Cloudflare`)
          }

          const container = await containerFor(stepId, workspace)
          const input = await inputRevision(stepId, workspace)
          await startFork(stepId, container, input)

          return fileOperation(stepId, "exists", async () => {
            await forkFrom(stepId, container, input)
            return container.exists(path, workspace.cwd, stepId, input, stepContainer(stepId))
          })
        },
        catch: RunnerOperationError.from,
      }),
      readFile: (workspace, path, stepId) => Effect.tryPromise({
        try: async () => {
          if (workspace.kind !== "remote" || workspace.id !== options.workspaceId) {
            throw new Error(`Workspace ${workspace.cwd} does not belong to this Container`)
          }

          const revision = workspace.revision
          if (revision && revision.provider !== "cloudflare-container") {
            throw new Error(`Cannot materialize ${revision.provider} with Cloudflare`)
          }

          const container = await containerFor(stepId, workspace)
          const input = await inputRevision(stepId, workspace)
          await startFork(stepId, container, input)

          return fileOperation(stepId, "read", async () => {
            await forkFrom(stepId, container, input)
            return container.readFile(path, workspace.cwd, stepId, input, stepContainer(stepId))
          })
        },
        catch: RunnerOperationError.from,
      }),
    },
    persistence: {
      commit: ({ stepId, workspace }) => Effect.tryPromise({
        try: async () => {
          if (workspace.kind !== "remote" || workspace.id !== options.workspaceId) {
            throw new Error(`Workspace ${workspace.cwd} does not belong to this Container`)
          }

          if (workspace.revision && workspace.revision.provider !== "cloudflare-container") {
            throw new Error(`Cannot materialize ${workspace.revision.provider} with Cloudflare`)
          }
          await containerFor(stepId, workspace)
          const input = await inputRevision(stepId, workspace)
          const record: WorkspaceCommit = {
            stepId, cwd: workspace.cwd,
            ...(input ? { revision: input } : {}),
            ...(stepContainer(stepId) ? { options: stepContainer(stepId)! } : {}),
          }
          // The run's checkout, unchanged, when the image is the environment (no
          // workspace cache): its forks check the commit out themselves, so it is
          // never snapshotted, however many actions consume it.
          const plainCheckout = imageEnvironment && checkedOut && !snapshotEveryAction && !workspace.revision && !changed.has(stepId)
          // Snapshot only when it earns its keep: every action when configured,
          // a forked workspace (its consumers fork again), or a changed environment.
          const durable = !plainCheckout && (snapshotEveryAction || saveEnvironment ||
            await routes.get(stepId) !== undefined && await routes.get(stepId) !== primaryName ||
            fanout === undefined || fanout === null || fanout.includes(stepId))
          const commit = async (): Promise<ContainerSnapshotValue> => {
            if (plainCheckout) return { ...await primary.commitLive(`${stepId}-workspace`, record), checkout: true }
            await forkFrom(stepId, await containerFor(stepId, workspace), input)
            if (!durable) return (await containerFor(stepId, workspace)).commitLive(`${stepId}-workspace`, record)
            for (let attempt = 0; ; attempt++) {
              try {
                const snapshot = await (await containerFor(stepId, workspace)).checkpoint(
                  `${stepId}-workspace`,
                  options.reuseWorkspace === false,
                  record,
                )
                return snapshot
              } catch (error) {
                if (!recordedCommands.has(stepId) || attempt === 2 || !(error instanceof Error) ||
                  Object.getPrototypeOf(error) !== Error.prototype || error.name !== "Error" ||
                  !/^The container snapshot could not be completed due to an internal error(?:; try again(?: \(reference ID: [a-zA-Z0-9-]+\))?)?$/.test(error.message)) throw error
                console.warn("Retrying workspace snapshot", { stepId, attempt: attempt + 2, error: error.message })
                await new Promise(resolve => setTimeout(resolve, 1000 * 2 ** attempt))
              }
            }
          }
          const snapshot = !recordedCommands.has(stepId) ? await bodyOperation(stepId, `${stepId}:commit`, commit) :
            await options.step.do(`${stepId}:commit`, { retries: { limit: 0, delay: "1 second" },
              timeout: "10 minutes" }, commit)

          if (cache && durable && saveEnvironment) {
            await bodyOperation(stepId, `${stepId}:cache`, async () => {
              await cache!.putCachedSnapshot("latest", snapshot)
              if (environmentFingerprint) await cache!.putCachedFingerprint(environmentFingerprint)
            })
          }

          const revision: CI.WorkspaceCheckpointHandle = {
            provider: "cloudflare-container",
            value: snapshot,
          }

          return workspace.withRevision(revision)
        },
        catch: RunnerOperationError.from,
      }),
      checkpoint: ({ name, stepId, workspace }) => Effect.tryPromise({
        try: async () => {
          if (workspace.kind !== "remote" || workspace.id !== options.workspaceId) {
            throw new Error(`Workspace ${workspace.cwd} does not belong to this Container`)
          }

          if (workspace.revision && workspace.revision.provider !== "cloudflare-container") {
            throw new Error(`Cannot materialize ${workspace.revision.provider} with Cloudflare`)
          }
          const container = await containerFor(stepId, workspace)
          const input = await inputRevision(stepId, workspace)
          const checkpointId = name.replaceAll(/[^a-zA-Z0-9_-]/g, "-")
          const snapshot = await bodyOperation(stepId, `${stepId}:checkpoint-${checkpointId}`, async () => {
            // A publishing action may not have executed a command/read yet.
            // Materialize its dependency revision before capturing this snapshot.
            await forkFrom(stepId, container, input)
            const exists = await container.exists(".", workspace.cwd, stepId,
              input, stepContainer(stepId))
            if (!exists) throw new Error("Cannot checkpoint a missing workspace")
            return container.checkpoint(name)
          })
          if (awaitsApproval(name)) await pause(stepId, container)

          return {
            provider: "cloudflare-container",
            value: snapshot,
          }
        },
        catch: RunnerOperationError.from,
      }),
      restore: ({ checkpoint, stepId }) => Effect.tryPromise({
        try: async () => {
          if (checkpoint.workspace.kind !== "remote" || checkpoint.workspace.id !== options.workspaceId) {
            throw new Error("Checkpoint workspace does not belong to this run")
          }
          if (checkpoint.handle.provider !== "cloudflare-container") {
            throw new Error(`Cannot restore ${checkpoint.handle.provider} with Cloudflare`)
          }

          const container = await containerFor(stepId, checkpoint.workspace)
          if (slotTurns.has(stepId)) await slot(stepId)
          // What it ran before is in the snapshot: a launch lost after this starts from there.
          launched.delete(stepId)
          await bodyOperation(stepId, `${stepId}:restore`, () =>
            container.restore(
              checkpoint.handle.value as ContainerSnapshotValue,
              stepContainer(stepId),
            ))

          // Subsequent reads/commands must keep this restored snapshot, not
          // rematerialize the older revision carried by the publishing workspace.
          return checkpoint.workspace.withRevision(checkpoint.handle)
        },
        catch: RunnerOperationError.from,
      }),
    },
  }
  return runner
}

/** Static workflows or event-time discovery; factories must checkpoint external reads. */
export const workflowEntrypoint = <
  A,
  Environment extends WorkflowEnvironment = WorkflowEnvironment,
>(
  workflow: CI.Workflow<A> | ((parameters: WorkflowParameters, step: WorkflowStep) => Promise<CI.Workflow<A>>),
  options: WorkflowEntrypointOptions<Environment> = {},
) => class EffectCIWorkflow extends WorkflowEntrypoint<
  Environment,
  WorkflowParameters
> {
  override async run(
    event: Readonly<WorkflowEvent<WorkflowParameters>>,
    step: WorkflowStep,
  ) {
    const binding = this.env.Workspace ??
      (this.ctx.exports as unknown as {
        readonly WorkspaceContainer?: DurableObjectNamespace
      }).WorkspaceContainer

    if (!binding) {
      throw new Error("WorkspaceContainer is not exported or bound")
    }

    const parameters: WorkflowParameters = event.schedule
      ? await scheduledParameters(event.schedule, step, this.env, options.scheduled)
      : event.payload
    const withCheckoutToken = options.checkout?.(this.env, parameters)
    const supersede = await options.supersede?.(this.env, { exports: this.ctx.exports, parameters })
    const runner = makeRunner({
      ...(options.durableCommands ? { durableCommands: true } : {}),
      binding,
      ...(withCheckoutToken ? { withCheckoutToken } : {}),
      ...(supersede ? { supersede } : {}),
      cache: options.cache ?? { key: "task-cache", keyFiles: [] },
      ...(options.container ? { container: options.container } : {}),
      repository: parameters.repository,
      ...(options.root ? { root: options.root } : {}),
      ...(options.reuseWorkspace === undefined
        ? {}
        : { reuseWorkspace: options.reuseWorkspace }),
      ...(options.workspaceSnapshots ? { workspaceSnapshots: options.workspaceSnapshots } : {}),
      revision: parameters.revision,
      step,
      workspaceId: event.instanceId,
    })

    const definition = typeof workflow === "function"
      ? await workflow(parameters, step)
      : workflow
    // No event: a plain run of the revision, a Push, as a plain local `effect-ci run` is.
    const runEvent = CIInternal.eventFromName(parameters.event?.type ?? "push", {
      ...(parameters.event ? {} : { unnamed: true }),
      provider: parameters.event?.provider ?? "cloudflare",
      payload: parameters.event?.payload ?? parameters,
      ...(parameters.event?.ref ? { ref: parameters.event.ref } : {}),
      ...(parameters.event?.comparison ? { comparison: parameters.event.comparison } : {}),
      sha: parameters.revision,
      source: {
        kind: "git",
        repository: parameters.repository,
        revision: parameters.revision,
      },
    })
    await planWorkspaceFanout(runner, step, definition, runEvent)
    // A Workflow replays run() after every wait, so a workflow's own notifiers would post again.
    // The host posts its own durable run card instead.
    const result = await Effect.runPromise(withWobsLogging(CI.run(CI.workflow(definition.id, definition.effect), {
      ci: true,
      env: "cloudflare",
      event: runEvent,
      executor: runner.executor,
      actionExecutor: runner.actionExecutor,
      ...(options.onAttempt ? { onAttempt: makeHostAttemptHandler(step, options.onAttempt, {
        environment: this.env, exports: this.ctx.exports,
        instanceId: event.instanceId, parameters,
      }) } : {}),
      output: "silent",
      ...(options.secrets ? { secrets: options.secrets(this.env) } : {}),
      source: runner.source,
      ...(options.checkCache
        ? { checkCache: options.checkCache(this.env, { runner }) }
        : {}),
      ...(options.stepResultCache
        ? { stepResultCache: options.stepResultCache(this.env, { runner }) }
        : {}),
      ...(options.workspaceChanges ? { workspaceChanges: { changed: request => Effect.suspend(() =>
        options.workspaceChanges!(this.env, { runner, exports: this.ctx.exports,
          instanceId: event.instanceId, parameters }).changed(request)) } } : {}),
      workspaceFileSystem: runner.fileSystem,
      workspacePersistence: runner.persistence,
    }), { workflow: definition.id, instance: event.instanceId }, this.env))

    return result.plan
  }
}
export { workspaceFanout } from "./workspace-fanout.ts"
export { hostedCheckBytes, verifyHostedCheckEvidence, type HostedCheckIdentity } from "./check-evidence.ts"
export { readGitHubCheckNote, type GitHubCheckNote, type GitHubCheckNoteReader } from "./check-note.ts"
export { hostedCheckCache, type HostedCheckCacheOptions } from "./check-cache.ts"
