import * as CI from "@effect-ci-testbed/ci"
import { gitSourceChangesCommand, parseGitSourceChanges } from "@effect-ci-testbed/ci/source-changes"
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
import { cleanCheckoutCommand } from "./source-checkout.ts"
import { containerShell } from "./container-shell.ts"
import { capturedCommand, readCapturedCommand } from "./captured-command.ts"
import { makeHostAttemptHandler, type HostAttemptHandler } from "./host-attempt.ts"
export { makeHostAttemptHandler, type HostAttemptHandler, type HostAttemptContext } from "./host-attempt.ts"
import { makeCommandStepExecutor } from "./command-step.ts"
import { executeRecordedCommandStep } from "./recorded-command-step.ts"
import { commandFailure } from "./command-error.ts"
import { cacheIdentity } from "./cache-identity.ts"
import { taskCacheProgram } from "@effect-ci-testbed/ci/task-cache"
import { makeActionExecutor } from "./action-step.ts"
import type { SourceFile } from "./artifacts-source.ts"
import { withWobsLogging } from "./wobs-logger.ts"
import { authenticatedGitFailure, checkoutRepositoryPath, gitCheckoutHost, gitCheckoutRequest } from "./git-checkout-proxy.ts"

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
const defaultTargetDirectory = "/workspace/repository"
const liveRevisionLost = "This workspace revision was never snapshotted and has since changed or stopped. Rerun the workflow, or set workspaceSnapshots: \"every-action\" for workflows that fork a workspace after another action changed it"
const isLive = (revision?: { readonly id: string }) => revision?.id.startsWith("live:") === true
// Dependency and toolchain inputs. A prepared environment is saved again only when these change.
const environmentFiles = /(^|\/)(pnpm-lock\.yaml|pnpm-workspace\.yaml|package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|bun\.lockb?|deno\.lock|Cargo\.lock|go\.sum|uv\.lock|poetry\.lock|Pipfile\.lock|Gemfile\.lock|composer\.lock|mise\.toml|\.tool-versions|\.nvmrc|\.node-version)$/
const uncheckpointedContainerLost = "Workspace has uncheckpointed changes but its container stopped; inspect the failed action, never restore an ancestor or rerun its commands automatically"

export interface ContainerExecutionResult {
  readonly exitCode: number
  readonly stderr: string
  readonly stdout: string
}

export interface ContainerSnapshotValue {
  readonly id: string
  readonly name?: string
  readonly size: number
}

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

type RecordedCommandArgs = Parameters<WorkspaceContainer["execute"]>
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
  readonly launchRecordedCommand: (id: string, args: RecordedCommandArgs) => Promise<boolean>
  readonly recordedCommandResult: (id: string, args: RecordedCommandArgs) => Promise<RecordedCommandResult>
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
  ) => Promise<void>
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
  readonly environmentFingerprint: (cwd: string, options?: WorkspaceContainerOptions) => Promise<string>
  readonly getCachedFingerprint: () => Promise<string | undefined>
  readonly putCachedFingerprint: (fingerprint: string) => Promise<void>
  readonly learnFanout: () => Promise<ReadonlyArray<string> | null>
  readonly recordFanout: (producer: string) => Promise<void>
  readonly adoptWarm: () => Promise<string | undefined>
  readonly replenishWarm: (pool: string, snapshot: ContainerSnapshotValue, options: WorkspaceContainerOptions | undefined, size: number, idleMinutes: number) => Promise<void>
  readonly prewarm: (snapshot: ContainerSnapshotValue, options: WorkspaceContainerOptions | undefined, idleMinutes: number) => Promise<void>
  readonly claimWarm: () => Promise<boolean>
}

// Match public GitHub Linux runner CPU capacity for fresh and restored workspaces.
const defaultInstance = "standard-4"

export interface WorkspaceContainerOptions {
  readonly entrypoint?: ReadonlyArray<string>
  readonly image?: string
  readonly instance?: "lite" | "standard-1" | "standard-2" | "standard-3" | "standard-4"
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
}

interface WorkspaceContainerEnvironment {}

/** Host-only routing capability. No token or credentials are passed into the VM. */
export class GitCheckoutOutbound extends WorkerEntrypoint<unknown, { workspaceId: string; capability: string }> {
  override fetch(request: Request): Promise<Response> {
    const namespace = (this.ctx.exports as unknown as { WorkspaceContainer: DurableObjectNamespace<WorkspaceContainer> }).WorkspaceContainer
    return namespace.get(namespace.idFromString(this.ctx.props.workspaceId)).gitCheckoutFetch(request, this.ctx.props.capability)
  }
}

export class WorkspaceContainer extends DurableObject<WorkspaceContainerEnvironment> {
  private recording: { key: string; digest: string; directory: string } | undefined

  /** Host enrollment only. The first prototype supports trusted command-only
   * compute, without cache restoration, credentials or post-command effects. */
  protected supportsRecordedCommand(_args: RecordedCommandArgs): boolean { return false }

  private async commandRecordKey(id: string, args: RecordedCommandArgs) {
    if (!id || id.length > 512 || /[\x00-\x1f]/.test(id)) throw Error("Invalid command execution identity")
    const digest = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(args)))),
      byte => byte.toString(16).padStart(2, "0")).join("")
    return { key: `command-result:${id}`, digest }
  }

  /** Launch at most once. A committed launch marker is NEVER permission to
   * launch again, including when launch acknowledgement or this DO is lost. */
  async launchRecordedCommand(id: string, args: RecordedCommandArgs): Promise<boolean> {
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
      const work = this.execute(...args).then(async result => {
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
  private gitCheckout: { repository: string; token: string; capability: string; expiresAt: number; failure?: string } | undefined

  /** Called by the host outbound Worker, never exported as a public HTTP route. */
  async gitCheckoutFetch(request: Request, capability: string): Promise<Response> {
    const checkout = this.gitCheckout
    if (!checkout || checkout.capability !== capability || Date.now() >= checkout.expiresAt) return new Response("Git checkout inactive", { status: 403 })
    const response = await gitCheckoutRequest(request, checkout.repository, checkout.token)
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

  }

  private container() {
    const container = this.ctx.container

    if (!container) {
      throw new Error("No Container is configured for this Durable Object")
    }

    return container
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

  private async ensureRunning(options: WorkspaceContainerOptions = {}): Promise<void> {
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
      await this.waitUntilReady(options)
      this.workingCheckpointId = activeCheckpoint.id
      this.dirty = false

      return
    }

    const imageName = options.image ?? defaultImage
    const configuredImage = container.images[imageName]

    container.start({
      image: configuredImage ?? imageName,
      instance: options.instance ?? defaultInstance,
      entrypoint: [...(options.entrypoint ?? ["sleep", "infinity"])],
      enableInternet: true,
    })
    if (options.setupCommand) {
      const setup = await (await container.exec(["/bin/sh", "-c", options.setupCommand])).output()
      if (setup.exitCode !== 0)
        throw new Error(`Container setup failed: ${(decoder.decode(setup.stderr) || decoder.decode(setup.stdout)).slice(-2000)}`)
    }
    await this.waitUntilReady(options)
  }

  private async waitUntilReady(options: WorkspaceContainerOptions): Promise<void> {
    if (!options.readyCommand) return

    const ready = await this.run(containerShell(options.readyCommand, options), undefined, options)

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
      this.workingCheckpointId = revision.id
      this.dirty = false
    }

    this.activeStepId = stepId
  }

  /** Host-owned network policy, reapplied before commands after starts/restores. */
  protected async configureOutbound(): Promise<void> {}

  /** Host-owned per-process environment. Never part of workspace options,
   * snapshots, command text or Workflow checkpoint values. */
  protected async processEnvironment(
    _command: ReadonlyArray<string>, _cwd?: string,
  ): Promise<Record<string, string> | undefined> { return undefined }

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
  ): Promise<ContainerExecutionResult> {
    await this.configureOutbound()
    const hostEnvironment = await this.processEnvironment(command, cwd)
    const environment = providedEnvironment && Object.keys(providedEnvironment).length ? { ...hostEnvironment, ...providedEnvironment } : hostEnvironment
    const redact = (text: string) => Object.entries(providedEnvironment ?? {}).reduce((result, [name, value]) =>
      /TOKEN|SECRET|PASSWORD/.test(name) && value ? result.replaceAll(value, "[REDACTED]") : result, text)
    const argv = [...this.processCommand(command, cwd, options)]
    const execOptions = cwd || environment || options.user ? { ...(cwd ? { cwd } : {}), ...(environment ? { env: environment } : {}),
      ...(options.user ? { user: options.user } : {}) } : undefined
    if (businessCommand && this.captureExecutionResult(options)) {
      if (this.recording) await this.ctx.storage.put(this.recording.key, {
        digest: this.recording.digest, directory: this.recording.directory, started: true,
      } satisfies RecordedCommand)
      const output = await capturedCommand({ argv,
        directory: this.recording?.directory ?? `/tmp/effect-ci-command-${crypto.randomUUID()}`,
        ...(this.recording ? { retain: true } : {}),
        running: () => this.container().running,
        exec: args => this.container().exec([...args], execOptions),
      })
      try { this.capturedExecutionResult({ exitCode: output.exitCode, recovered: output.recovered }) }
      catch { /* reporting cannot change or replay the completed command */ }
      return { exitCode: output.exitCode, stdout: redact(decoder.decode(output.stdout)), stderr: redact(decoder.decode(output.stderr)) }
    }
    const process = await this.container().exec(argv, execOptions)
    const output = await process.output()
    return { exitCode: output.exitCode, stderr: redact(decoder.decode(output.stderr)), stdout: redact(decoder.decode(output.stdout)) }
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

  async getCachedFingerprint(): Promise<string | undefined> {
    return this.ctx.storage.get<string>("cache:fingerprint")
  }

  async putCachedFingerprint(fingerprint: string): Promise<void> {
    await this.ctx.storage.put("cache:fingerprint", fingerprint)
  }

  /** Per-project lineage record: actions whose workspace more than one later
   * action consumed. Those keep a snapshot so a parallel or late consumer can
   * fork it. null means this project has never run: snapshot everything once. */
  async learnFanout(): Promise<ReadonlyArray<string> | null> {
    return this.ctx.blockConcurrencyWhile(async () => {
      const fanout = await this.ctx.storage.get<string[]>("lineage:fanout")
      if (!fanout) await this.ctx.storage.put("lineage:fanout", [])
      return fanout ?? null
    })
  }

  async recordFanout(producer: string): Promise<void> {
    await this.ctx.blockConcurrencyWhile(async () => {
      const fanout = await this.ctx.storage.get<string[]>("lineage:fanout") ?? []
      if (!fanout.includes(producer)) await this.ctx.storage.put("lineage:fanout", [...fanout, producer].slice(-256))
    })
  }

  /** Warm pool coordinator: hand out one running, already-restored environment. */
  async adoptWarm(): Promise<string | undefined> {
    return this.ctx.blockConcurrencyWhile(async () => {
      const ready = (await this.ctx.storage.get<Array<{ name: string; until: number }>>("warm:ready") ?? [])
        .filter(member => member.until > Date.now())
      const member = ready.shift()
      await this.ctx.storage.put("warm:ready", ready)
      return member?.name
    })
  }

  /** Start replacements in the background so the next run finds one ready. */
  async replenishWarm(pool: string, snapshot: ContainerSnapshotValue, options: WorkspaceContainerOptions | undefined,
    size: number, idleMinutes: number): Promise<void> {
    // A start that never reports back (evicted coordinator) expires after 3 minutes.
    const pending = (await this.ctx.storage.get<number[]>("warm:starting") ?? []).filter(since => since > Date.now() - 180_000)
    const ready = (await this.ctx.storage.get<Array<{ name: string; until: number }>>("warm:ready") ?? [])
      .filter(member => member.until > Date.now())
    const missing = size - ready.length - pending.length
    if (missing <= 0) return
    const started = Date.now()
    await this.ctx.storage.put("warm:starting", [...pending, ...Array.from({ length: missing }, () => started)])
    const namespace = (this.ctx.exports as unknown as { WorkspaceContainer?: DurableObjectNamespace }).WorkspaceContainer
    if (!namespace) return
    for (let index = 0; index < missing; index++) {
      const name = `${pool}:warm=${crypto.randomUUID()}`
      this.ctx.waitUntil((async () => {
        try {
          await (namespace.getByName(name) as unknown as WorkspaceContainerStub).prewarm(snapshot, options, idleMinutes)
          await this.ctx.blockConcurrencyWhile(async () => {
            const current = await this.ctx.storage.get<Array<{ name: string; until: number }>>("warm:ready") ?? []
            await this.ctx.storage.put("warm:ready", [...current, { name, until: Date.now() + idleMinutes * 60_000 - 60_000 }])
          })
        } catch (error) {
          console.warn("Warm environment failed to start", { error: error instanceof Error ? error.message : String(error) })
        } finally {
          await this.ctx.blockConcurrencyWhile(async () => {
            const starting = await this.ctx.storage.get<number[]>("warm:starting") ?? []
            const index = starting.indexOf(started)
            if (index >= 0) starting.splice(index, 1)
            await this.ctx.storage.put("warm:starting", starting)
          })
        }
      })())
    }
  }

  /** A pool member: the environment snapshot, restored and running, waiting for a run. */
  async prewarm(snapshot: ContainerSnapshotValue, options: WorkspaceContainerOptions = {}, idleMinutes = 15): Promise<void> {
    await this.restore(snapshot, options)
    // Without this the platform stops the container soon after this object goes idle.
    await this.keepContainer(idleMinutes * 60_000)
    await this.ctx.storage.put({ "warm:until": Date.now() + idleMinutes * 60_000, "warm:adopted": false })
    await this.ctx.storage.setAlarm(Date.now() + idleMinutes * 60_000)
  }

  /** The run that adopts this member becomes its only owner. */
  async claimWarm(): Promise<boolean> {
    return this.ctx.blockConcurrencyWhile(async () => {
      if (await this.ctx.storage.get("warm:adopted") !== false || !this.container().running) return false
      await this.ctx.storage.put("warm:adopted", true)
      // From here it is an ordinary run workspace: stop soon after the run goes idle.
      await this.keepContainer(60_000)
      return true
    })
  }

  private async keepContainer(milliseconds: number): Promise<void> {
    const container = this.container() as unknown as { setInactivityTimeout?: (ms: number) => Promise<void> }
    try { await container.setInactivityTimeout?.(milliseconds) } catch { /* older runtimes: default stop */ }
  }

  /** Release an unadopted member at its idle deadline. */
  override async alarm(): Promise<void> {
    if (await this.ctx.storage.get("warm:adopted") !== false) return
    if (Date.now() < (await this.ctx.storage.get<number>("warm:until") ?? 0)) {
      await this.ctx.storage.setAlarm(await this.ctx.storage.get<number>("warm:until") ?? Date.now())
      return
    }
    await this.ctx.storage.put("warm:adopted", true)
    if (this.container().running) await this.container().destroy("Releasing an idle warm environment")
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

  async checkout(
    repository: string,
    revision: string,
    targetDirectory = defaultTargetDirectory,
    options: WorkspaceContainerOptions = {},
    token?: string,
    cachePaths: ReadonlyArray<string> = [],
  ): Promise<void> {
    await this.ensureRunning(options)
    await this.markMutation()

    const git = await this.run(containerShell("command -v git", options))

    if (git.exitCode !== 0) {
      const installGit = await this.run(containerShell(
        "apt-get update && apt-get install --yes --no-install-recommends ca-certificates git", options,
      ))

      if (installGit.exitCode !== 0) {
        throw new Error(installGit.stderr || installGit.stdout || "git installation failed")
      }
    }

    if (this.gitCheckout) throw new Error("Git checkout already active")
    let remote = repository
    if (token) {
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
    // Disable credential helpers, inherited headers, redirects and repository hooks.
    // These are non-secret switches: only the host proxy has authentication.
    const gitPolicy = ["-c", "credential.helper=", "-c", "http.extraHeader=", "-c", "http.followRedirects=false", "-c", "core.hooksPath=/dev/null"]
    try {
      const existing = await this.run(["test", "-d", `${targetDirectory}/.git`])

      if (existing.exitCode !== 0) {
        const clone = await this.run([
          "git",
          ...gitPolicy,
          "clone",
          "--no-checkout",
          remote,
          targetDirectory,
        ])

        if (clone.exitCode !== 0) {
          throw token ? new Error(this.gitCheckout?.failure ? `Authenticated git clone failed (${this.gitCheckout.failure})` : authenticatedGitFailure("clone", clone.stderr).message) : new Error(clone.stderr || clone.stdout || "git clone failed")
        }
      }

      // Persist the canonical, token-free source identity, not the ephemeral proxy.
      const origin = await this.run(["git", ...gitPolicy, "-C", targetDirectory, "remote", "set-url", "origin", repository])
      if (origin.exitCode !== 0) throw new Error("Git source identity update failed")
      const fetch = await this.run([
        "git",
        ...gitPolicy,
        "-C",
        targetDirectory,
        "fetch",
        "--depth=1",
        remote,
        revision,
      ])

      if (fetch.exitCode !== 0) {
        throw token ? new Error(this.gitCheckout?.failure ? `Authenticated git fetch failed (${this.gitCheckout.failure})` : authenticatedGitFailure("fetch", fetch.stderr).message) : new Error(fetch.stderr || fetch.stdout || "git fetch failed")
      }

      // Revoke before checking out project-controlled files or running any hooks.
      this.gitCheckout = undefined
      const checkout = await this.run([
        "git",
        ...gitPolicy,
        "-C",
        targetDirectory,
        "checkout",
        "--force",
        "FETCH_HEAD",
      ])

      if (checkout.exitCode !== 0) {
        throw new Error(checkout.stderr || checkout.stdout || "git checkout failed")
      }

      // A cache snapshot is transport, not the next run's source workspace. Keep
      // only the declared cache directories; stale outputs and dependencies go away.
      const clean = await this.run(cleanCheckoutCommand(targetDirectory, cachePaths))
      if (clean.exitCode !== 0) {
        throw new Error(clean.stderr || clean.stdout || "git clean failed")
      }
    } finally {
      // Failure, timeout/restart, and cache re-checkout all fail closed. State is
      // deliberately memory-only: snapshots and durable storage contain no token.
      this.gitCheckout = undefined
    }
  }

  /** A serial action continues in this live workspace when its input revision
   * is exactly what this workspace last committed and no other action owns it.
   * Snapshots stay durability only: they are restored after a lost container,
   * never between serial actions. A durable claim keeps the choice stable when
   * the Workflow replays; parallel consumers of the same revision fork. */
  async claimLineage(stepId: string, revisionId: string): Promise<boolean> {
    return this.ctx.blockConcurrencyWhile(async () => {
      const claim = await this.ctx.storage.get<{ stepId: string; revisionId: string }>("lineageClaim")
      if (claim) return claim.stepId === stepId && claim.revisionId === revisionId
      if (await this.workingMutation()) return false
      const current = await this.ctx.storage.get<string | null>("liveRevision") ||
        (await this.ctx.storage.get<ContainerSnapshotValue>("activeCheckpoint"))?.id
      if (current !== revisionId) return false
      await this.ctx.storage.put("lineageClaim", { stepId, revisionId })
      return true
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

  /** Snapshot a live revision for a fork or an output inspection, once. */
  async realizeLive(revisionId: string): Promise<ContainerSnapshotValue> {
    return this.ctx.blockConcurrencyWhile(async () => {
      const realized = await this.ctx.storage.get<ContainerSnapshotValue>(`realized:${revisionId}`)
      if (realized) return snapshotValue(realized)
      if (!this.container().running || await this.workingMutation() ||
        await this.ctx.storage.get<string | null>("liveRevision") !== revisionId) throw new Error(liveRevisionLost)
      const snapshot = await this.container().snapshotContainer({ name: `realize-${revisionId.slice(5)}` })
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
      { ...CI.packageCacheEnvironment, ...processEnvironment })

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
    const snapshot = await this.container().snapshotContainer({ name })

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
    this.activeStepId = undefined
    this.dirty = false
    this.workingCheckpointId = snapshot.id
  }
}

export type WorkspaceSnapshots = "every-action" | "when-needed"

export interface RunnerOptions {
  readonly commandEnvironment?: (stepId: string) => Promise<Record<string, string>>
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
   * actions consume (learned per project), a fork, an output inspection, or a
   * changed environment (lockfiles/toolchain). A lost container fails the run.
   * "every-action" snapshots after each action so a lost container resumes. */
  readonly workspaceSnapshots?: WorkspaceSnapshots
  /** Running environments kept ready per cache identity ("when-needed" only).
   * Default 1, released after 15 idle minutes; size 0 disables. */
  readonly warmPool?: { readonly size: number; readonly idleMinutes: number }
  readonly revision: string
  readonly step: WorkflowStep
  readonly targetDirectory?: string
  readonly token?: string | (() => Promise<string>)
  /** Host-only credential lifetime; the callback encloses just clone/fetch.
   * Never journal its token or expose it to project commands. */
  readonly withCheckoutToken?: (checkout: (token: string | undefined) => Promise<void>) => Promise<void>
  readonly workspaceId: string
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
}

export interface WorkflowParameters {
  readonly repository: string
  readonly revision: string
  /** Normalized triggering event; source identity always comes from repository/revision. */
  readonly event?: Pick<CI.WorkflowEventShape, "type" | "ref" | "payload" | "comparison">
}

export interface WorkflowEnvironment {
  /**
   * An explicit cross-Worker binding. Same-Worker entrypoints use
   * `ctx.exports.WorkspaceContainer` instead.
   */
  readonly Workspace?: DurableObjectNamespace
}

export interface WorkflowEntrypointOptions<Environment extends WorkflowEnvironment = WorkflowEnvironment, Parameters extends WorkflowParameters = WorkflowParameters> {
  readonly durableCommands?: boolean
  /** Record the actual CI attempt, including successful outputs on failure.
   * Host-only persistence is authoritative; this does not authorize result reuse. */
  readonly onAttempt?: HostAttemptHandler<Environment, Parameters>
  readonly cache?: CI.WorkspaceCachePolicy | false
  readonly container?: WorkspaceContainerOptions
  readonly reuseWorkspace?: boolean
  readonly workspaceSnapshots?: WorkspaceSnapshots
  readonly warmPool?: { readonly size: number; readonly idleMinutes: number }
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

export const makeRunner = (options: RunnerOptions): Runner => {
  if (options.commandEnvironment && options.durableCommands) throw new Error("Ephemeral workload credentials cannot be recorded in durable commands")
  let sourceSequence = 0
  let outputSequence = 0
  const activeBodies = new Set<string>()
  const fileSequences = new Map<string, number>()
  const commandSequences = new Map<string, number>()
  const recordedCommands = new Set<string>()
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
  // The run's live workspace: its own object, or an adopted warm environment.
  let primaryName = options.workspaceId
  let primary = options.binding.getByName(primaryName) as unknown as WorkspaceContainerStub
  const lineage = () => options.binding.getByName(`lineage:v1:${options.repository}#${options.root ?? "."}`) as unknown as WorkspaceContainerStub
  let fanout: ReadonlyArray<string> | null | undefined
  // One route per action: a serial action continues in the run's live workspace
  // (GitHub's one-workspace job); only a parallel consumer forks from the snapshot.
  const routes = new Map<string, Promise<string>>()
  const containerFor = async (
    stepId: string,
    workspace?: CI.Workspace,
  ): Promise<WorkspaceContainerStub> => {
    const revision = workspace?.revision?.value as ContainerSnapshotValue | undefined
    if (!revision) return options.binding.getByName(primaryName) as unknown as WorkspaceContainerStub
    let route = routes.get(stepId)
    if (!route) {
      route = Promise.resolve().then(() => primary.claimLineage(stepId, revision.id)).catch(() => false)
        .then(claimed => {
          // A second consumer: snapshot this producer in future runs of the project.
          if (!claimed && revision.name?.endsWith("-workspace"))
            void Promise.resolve().then(() => lineage().recordFanout(revision.name!.slice(0, -"-workspace".length))).catch(() => undefined)
          return claimed ? primaryName : `${options.workspaceId}:step=${stepId}`
        })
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
    if (!isLive(revision) || await routes.get(stepId) === primaryName) return revision
    let snapshot = realized.get(revision!.id)
    if (!snapshot) {
      snapshot = bodyOperation(stepId, `${stepId}:realize`, () => primary.realizeLive(revision!.id))
      realized.set(revision!.id, snapshot)
    }
    return snapshot
  }
  const snapshotEveryAction = options.workspaceSnapshots === "every-action" || options.reuseWorkspace === false
  const warmPool = snapshotEveryAction ? { size: 0, idleMinutes: 0 } : options.warmPool ?? { size: 1, idleMinutes: 15 }
  // Whether this run's prepared environment differs from the cached one.
  let saveEnvironment = true
  let environmentFingerprint: string | undefined
  let identityName = ""
  let cache: WorkspaceContainerStub | undefined
  let cachePolicy = options.cache === false ? undefined : options.cache
  const targetDirectory = options.targetDirectory ?? defaultTargetDirectory
  const checkout = (cachePaths?: ReadonlyArray<string>) => {
    const perform = (token: string | undefined) => primary.checkout(
      options.repository, options.revision, targetDirectory, options.container, token, cachePaths,
    )
    return options.withCheckoutToken ? options.withCheckoutToken(perform) : (async () => {
      const token = typeof options.token === "function" ? await options.token() : options.token
      await perform(token)
    })()
  }

  const runner: Runner = {
    outputs: {
      inspect: (workspace, patterns) => Effect.gen(function* () {
        if (workspace.kind !== "remote" || workspace.id !== options.workspaceId || workspace.revision?.provider !== "cloudflare-container")
          return yield* Effect.fail(Error("Output comparison requires this run's immutable Cloudflare workspace"))
        const value = workspace.revision.value as ContainerSnapshotValue
        // An immutable record needs a real snapshot; take one of a live revision once.
        const immutable = isLive(value) ? yield* Effect.tryPromise({ try: () =>
          options.step.do(`outputs:realize:${value.id}`, () => primary.realizeLive(value.id)), catch: error => error }) : value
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
              identityName = identity
            }
          }
          if (!snapshotEveryAction) saveEnvironment = sourceFirst && cache !== undefined
          let restored = false
          if (cache) {
            const snapshot = await options.step.do("workspace-cache:restore", () =>
              cache!.getCachedSnapshot("latest"))

            if (snapshot) {
              restored = true
              // A warm environment is this snapshot already running: adopt it
              // instead of booting one, then start the next run's replacement.
              const pool = warmPool.size > 0 ? options.binding.getByName(`warm:${identityName}`) as unknown as WorkspaceContainerStub : undefined
              const adopted = pool ? await options.step.do("workspace-cache:adopt", async () => {
                try {
                  const name = await pool.adoptWarm()
                  return name && await (options.binding.getByName(name) as unknown as WorkspaceContainerStub).claimWarm() ? name : null
                } catch { return null }
              }) : null
              if (adopted) {
                primaryName = adopted
                primary = options.binding.getByName(adopted) as unknown as WorkspaceContainerStub
              } else {
                await options.step.do("workspace-cache:materialize", () =>
                  primary.restore(snapshot, options.container))
              }
              if (pool) await options.step.do("workspace-cache:replenish", async () => {
                try { await pool.replenishWarm(`warm:${identityName}`, snapshot, options.container, warmPool.size, warmPool.idleMinutes) }
                catch { /* a missing warm environment only costs the next run a boot */ }
              })
            }
          }
          if (!snapshotEveryAction) fanout = await options.step.do("workspace-lineage:fanout", async () => {
            try { return await lineage().learnFanout() } catch { return null }
          })

          // Keep the previous run's declared cache paths through the clean; this
          // run's own paths are read from its source right after checkout.
          const keepPaths = cachePolicy && !sourceFirst && discoverPaths
            ? await options.step.do("workspace-cache:previous-paths", () =>
                primary.taskCachePaths(targetDirectory, options.root, options.container))
            : cachePolicy?.paths
          await options.step.do("checkout", async () => {
            await checkout(keepPaths)
          })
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
      execute: ({ command, commandIndex, onOutput, options: stepOptions, stepId, workspace }) => Effect.tryPromise({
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
          if (options.durableCommands && !activeBodies.has(stepId) && (stepOptions.retries?.limit ?? 0) === 0) {
            const sequence = commandIndex ?? (commandSequences.get(stepId) ?? 0) + 1
            commandSequences.set(stepId, sequence)
            const id = JSON.stringify([stepId, sequence])
            const args: RecordedCommandArgs = [command, workspace.cwd, stepId,
              input, cachePolicy?.paths, targetDirectory, options.container]
            const recorded = await executeRecordedCommandStep(options.step,
              { command, stepId, workspace, options: stepOptions }, `command:${id}`, {
                launch: async () => (await containerFor(stepId, workspace)).launchRecordedCommand(id, args),
                result: async () => (await containerFor(stepId, workspace)).recordedCommandResult(id, args),
              })
            if (recorded) {
              recordedCommands.add(stepId)
              if (recorded.stdout) onOutput("stdout", recorded.stdout)
              if (recorded.stderr) onOutput("stderr", recorded.stderr)
              return recorded
            }
          }
          const environment = await options.commandEnvironment?.(stepId)
          const execute = async () => {
            try {
              return await container.execute(
                command, workspace.cwd, stepId,
                input,
                cachePolicy?.paths, targetDirectory, options.container, environment,
              )
            } catch {
              // Redact the host cause before crossing any native checkpoint.
              throw new CI.CommandExecutionError(stepId, command, workspace.cwd)
            }
          }
          const result = activeBodies.has(stepId) ? await execute() : await executeCommand(
            { command, ...(commandIndex === undefined ? {} : { commandIndex }), stepId, workspace, options: stepOptions },
            execute,
          )
          if (result.exitCode !== 0) throw commandFailure({ stepId, command, workspace }, result)

          if (result.stdout) onOutput("stdout", result.stdout)
          if (result.stderr) onOutput("stderr", result.stderr)

          return result
        },
        catch: (error) => error instanceof CI.CommandError || error instanceof CI.CommandCheckpointError || error instanceof CI.CommandExecutionError
          ? error
          // RPC/setup/output failures do not establish a child process exit.
          // Do not copy arbitrary provider causes (which may contain secrets).
          : new CI.CommandExecutionError(stepId, command, workspace.cwd),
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

          return fileOperation(stepId, "exists", () =>
            container.exists(
              path,
              workspace.cwd,
              stepId,
              input,
              options.container,
            ))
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

          return fileOperation(stepId, "read", () =>
            container.readFile(
              path,
              workspace.cwd,
              stepId,
              input,
              options.container,
            ))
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
            ...(options.container ? { options: options.container } : {}),
          }
          // Snapshot only when it earns its keep: every action when configured,
          // a forked workspace (its consumers fork again), or a changed environment.
          const durable = snapshotEveryAction || saveEnvironment ||
            await routes.get(stepId) !== undefined && await routes.get(stepId) !== primaryName ||
            fanout === undefined || fanout === null || fanout.includes(stepId)
          const commit = async () => {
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
            const exists = await container.exists(".", workspace.cwd, stepId,
              input, options.container)
            if (!exists) throw new Error("Cannot checkpoint a missing workspace")
            return container.checkpoint(name)
          })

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
          await bodyOperation(stepId, `${stepId}:restore`, () =>
            container.restore(
              checkpoint.handle.value as ContainerSnapshotValue,
              options.container,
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

    const runner = makeRunner({
      ...(options.durableCommands ? { durableCommands: true } : {}),
      binding,
      cache: options.cache ?? { key: "task-cache", keyFiles: [] },
      ...(options.container ? { container: options.container } : {}),
      repository: event.payload.repository,
      ...(options.root ? { root: options.root } : {}),
      ...(options.reuseWorkspace === undefined
        ? {}
        : { reuseWorkspace: options.reuseWorkspace }),
      ...(options.workspaceSnapshots ? { workspaceSnapshots: options.workspaceSnapshots } : {}),
      ...(options.warmPool ? { warmPool: options.warmPool } : {}),
      revision: event.payload.revision,
      step,
      workspaceId: event.instanceId,
    })

    const definition = typeof workflow === "function"
      ? await workflow(event.payload, step)
      : workflow
    const result = await Effect.runPromise(withWobsLogging(CI.run(definition, {
      ci: true,
      env: "cloudflare",
      event: {
        type: event.payload.event?.type ?? "workflow_dispatch",
        payload: event.payload.event?.payload ?? event.payload,
        ...(event.payload.event?.ref ? { ref: event.payload.event.ref } : {}),
        ...(event.payload.event?.comparison ? { comparison: event.payload.event.comparison } : {}),
        revision: event.payload.revision,
        source: {
          kind: "git",
          repository: event.payload.repository,
          revision: event.payload.revision,
        },
      },
      executor: runner.executor,
      actionExecutor: runner.actionExecutor,
      ...(options.onAttempt ? { onAttempt: makeHostAttemptHandler(step, options.onAttempt, {
        environment: this.env, exports: this.ctx.exports,
        instanceId: event.instanceId, parameters: event.payload,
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
          instanceId: event.instanceId, parameters: event.payload }).changed(request)) } } : {}),
      workspaceFileSystem: runner.fileSystem,
      workspacePersistence: runner.persistence,
    }), { workflow: definition.id, instance: event.instanceId }, this.env))

    return result.plan
  }
}
export { hostedCheckBytes, verifyHostedCheckEvidence, type HostedCheckIdentity } from "./check-evidence.ts"
export { readGitHubCheckNote, type GitHubCheckNote, type GitHubCheckNoteReader } from "./check-note.ts"
export { hostedCheckCache, type HostedCheckCacheOptions } from "./check-cache.ts"
