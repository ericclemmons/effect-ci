/**
 * Supersede per check, by inputs, on Cloudflare: one Workflow run per pushed commit, and one
 * `BranchCoordinator` Durable Object per repository and branch that the runs share.
 *
 * - A run announces its commit to its branch's coordinator when it starts. The branch head moves.
 * - A check (a command in an action nothing else consumes) runs traced in its Container. While it
 *   runs, it watches the branch head. When a newer commit changed what it read last time (its
 *   prediction), it is cancelled; otherwise it keeps running, and its result counts for the newer
 *   commit too. The protected default branch never cancels.
 * - Before running a check, a run looks for the latest attempt on its branch. A passed attempt
 *   whose reads the change didn't touch is reused. An attempt still in flight whose prediction the
 *   change didn't touch is waited for, and its real reads are checked once it finishes. Anything
 *   else runs here.
 *
 * The decisions are `@effect-ci/ci/supersede`'s (#555): the same `changedInput`, over changes from
 * an Artifacts tree walk instead of `git diff`.
 */
import * as Supersede from "@effect-ci/ci/supersede"
import * as CIInternal from "@effect-ci/ci/internal"
import { tracedInputs, type RawTrace } from "@effect-ci/ci/trace"

export interface CheckResult {
  readonly exitCode: number
  readonly stdout: string
  readonly stderr: string
}

/** What a check read, by path. Cloudflare keeps paths only: changes come from commits, not digests. */
export interface CheckReads {
  readonly files: Readonly<Record<string, true>>
  readonly dirs: Readonly<Record<string, true>>
}

/** One run of one check command on one commit. */
export interface CheckAttempt {
  readonly id: string
  /** The check: action, command and folder. */
  readonly key: string
  readonly label: string
  /** The Workflow instance that runs it. */
  readonly run: string
  readonly commit: string
  /** The reads it is expected to make: the check's last trace on this branch (or the default branch). */
  readonly prediction?: CheckReads
  readonly state: "running" | "passed" | "failed" | "cancelled"
  /** Newer commits it keeps running for: their changes left its inputs alone. */
  readonly countsFor: ReadonlyArray<string>
  readonly reads?: CheckReads
  readonly result?: CheckResult
  readonly cancelled?: { readonly by: string; readonly input: string }
  /** When the run that owns it last said it is still running it (its clock). A waiting run only
   * looks for change, so clocks need not agree. */
  readonly beat?: number
  /** Why a waiting run stopped waiting for it: its run ended without a result, or stopped beating. */
  readonly abandoned?: string
}

/** The coordinator's RPC surface, as a runner calls it. */
export interface BranchCoordinatorApi {
  push(commit: string): Promise<string | undefined>
  head(): Promise<string | undefined>
  last(key: string): Promise<CheckReads | undefined>
  latest(key: string, run: string): Promise<CheckAttempt | undefined>
  attempt(id: string): Promise<CheckAttempt | undefined>
  start(attempt: CheckAttempt): Promise<void>
  update(id: string, patch: AttemptPatch): Promise<void>
  log(line: string): Promise<void>
  timeline(): Promise<ReadonlyArray<string>>
  /** Push-driven supersession: the coordinator sends `watcher` (a WorkspaceContainer's id) a
   * `BranchEvent` on each new head and each attempt that finished. */
  watch?(watcher: string): Promise<void>
  unwatch?(watcher: string): Promise<void>
  /** A run ended: its attempts still running never finish (its Containers are gone). They fail,
   * abandoned, so runs waiting for them run the checks themselves. */
  ended?(run: string): Promise<ReadonlyArray<CheckAttempt>>
}

/** What a coordinator pushes to its watchers: the branch moved, or an attempt finished. */
export type BranchEvent = { readonly head: string } | { readonly attempt: CheckAttempt }

/** What a run changes on an attempt: its outcome, a heartbeat, or a newer commit it counts for. */
export type AttemptPatch = Partial<Pick<CheckAttempt, "state" | "reads" | "result" | "cancelled" | "beat" | "abandoned">> & { readonly countFor?: string }

/** Results kept per attempt. A Durable Object value holds at most 2 MB. */
const outputLimit = 32 * 1024
const readsLimit = 1024 * 1024
const keptAttempts = 20

const capped = (result: CheckResult): CheckResult => ({
  exitCode: result.exitCode,
  stdout: result.stdout.length > outputLimit ? result.stdout.slice(-outputLimit) : result.stdout,
  stderr: result.stderr.length > outputLimit ? result.stderr.slice(-outputLimit) : result.stderr,
})

/**
 * A branch's state (the `BranchCoordinator` Durable Object keeps one per repository and branch):
 * the branch head, every check attempt the branch's runs made, each check's last trace, and a
 * timeline of the decisions.
 */
export class BranchState implements BranchCoordinatorApi {
  readonly storage: Pick<DurableObjectStorage, "get" | "put" | "delete" | "list">
  constructor(storage: Pick<DurableObjectStorage, "get" | "put" | "delete" | "list">) { this.storage = storage }

  /** Moves the branch head to `commit`, unless the head was already there before (a late start). */
  async push(commit: string): Promise<string | undefined> {
    const previous = await this.storage.get<string>("head")
    if (previous === commit || await this.storage.get(`seen:${commit}`)) return previous
    await this.storage.put({ head: commit, [`seen:${commit}`]: Date.now() })
    await this.log(`${Supersede.short(commit)} pushed${previous ? ` after ${Supersede.short(previous)}` : ""}`)
    return previous
  }

  async head(): Promise<string | undefined> {
    return this.storage.get<string>("head")
  }

  async last(key: string): Promise<CheckReads | undefined> {
    return this.storage.get<CheckReads>(`last:${key}`)
  }

  /** The newest attempt at `key` by another run, if any. */
  async latest(key: string, run: string): Promise<CheckAttempt | undefined> {
    const ids = await this.storage.get<ReadonlyArray<string>>(`attempts:${key}`) ?? []
    for (const id of [...ids].reverse()) {
      const attempt = await this.storage.get<CheckAttempt>(`attempt:${id}`)
      if (attempt && attempt.run !== run) return attempt
    }
    return undefined
  }

  async attempt(id: string): Promise<CheckAttempt | undefined> {
    return this.storage.get<CheckAttempt>(`attempt:${id}`)
  }

  async start(attempt: CheckAttempt): Promise<void> {
    const ids = (await this.storage.get<ReadonlyArray<string>>(`attempts:${attempt.key}`) ?? []).filter(id => id !== attempt.id)
    const kept = [...ids, attempt.id]
    const dropped = kept.slice(0, -keptAttempts)
    await this.storage.put({ [`attempt:${attempt.id}`]: attempt, [`attempts:${attempt.key}`]: kept.slice(-keptAttempts) })
    if (dropped.length) await this.storage.delete(dropped.map(id => `attempt:${id}`))
  }

  async update(id: string, patch: AttemptPatch): Promise<void> {
    const attempt = await this.storage.get<CheckAttempt>(`attempt:${id}`)
    if (!attempt) return
    const { countFor, ...rest } = patch
    const { abandoned: _abandoned, ...kept } = attempt
    const next: CheckAttempt = {
      // Its own run's outcome: it was alive after all.
      ...(rest.state && !rest.abandoned ? kept : attempt), ...rest,
      ...(rest.result ? { result: capped(rest.result) } : {}),
      ...(countFor && !attempt.countsFor.includes(countFor) ? { countsFor: [...attempt.countsFor, countFor] } : {}),
    }
    await this.storage.put(`attempt:${id}`, next)
    // A passing, completely traced run predicts the check's next reads.
    if (next.state === "passed" && rest.reads) await this.storage.put(`last:${attempt.key}`, rest.reads)
  }

  async ended(run: string): Promise<ReadonlyArray<CheckAttempt>> {
    const ended: Array<CheckAttempt> = []
    for (const attempt of (await this.storage.list<CheckAttempt>({ prefix: "attempt:" })).values()) {
      if (attempt.run !== run || attempt.state !== "running") continue
      await this.update(attempt.id, { state: "failed", abandoned: `run ${run} ended without its result` })
      ended.push((await this.attempt(attempt.id))!)
    }
    return ended
  }

  async log(line: string): Promise<void> {
    const sequence = (await this.storage.get<number>("logSequence") ?? 0) + 1
    await this.storage.put({ logSequence: sequence, [`log:${String(sequence).padStart(8, "0")}`]: `${new Date().toISOString()} ${line}` })
    console.info("[supersede]", line)
  }

  async timeline(): Promise<ReadonlyArray<string>> {
    return [...(await this.storage.list<string>({ prefix: "log:" })).values()]
  }
}

/** The coordinator for `repository`'s `branch`. */
export const branchCoordinator = (namespace: DurableObjectNamespace, repository: string, branch: string): BranchCoordinatorApi =>
  namespace.getByName(`${repository}\n${branch}`) as unknown as BranchCoordinatorApi

/**
 * What changed between two commits of an Artifacts repository: a walk of both trees that skips
 * every subtree with the same hash. Added and deleted paths change their folders' listings, as
 * `git diff --name-status` does for #555's local runs.
 */
export const artifactsChanges = (artifacts: Artifacts, repo: string) => {
  const known = new Map<string, Promise<Supersede.CommitChanges>>()
  return (from: string, to: string): Promise<Supersede.CommitChanges> => {
    const key = `${from}..${to}`
    let changes = known.get(key)
    if (!changes) {
      changes = (async () => {
        if (from === to) return Supersede.changesOf(from, to, [])
        using repository = await artifacts.get(repo)
        const tree = async (commit: string) => {
          const read = await repository.readCommit(commit)
          if (!read) throw Error(`Commit ${commit} is not in ${repo}`)
          return read.treeHash
        }
        const paths: Array<Supersede.ChangedPath> = []
        const walk = async (left: string | undefined, right: string | undefined, prefix: string): Promise<void> => {
          const read = async (hash: string | undefined) => hash
            ? new Map((await repository.readTree(hash) ?? []).map(entry => [entry.name, entry] as const)) : new Map()
          const [before, after] = await Promise.all([read(left), read(right)])
          for (const name of new Set([...before.keys(), ...after.keys()])) {
            const [old, current] = [before.get(name), after.get(name)]
            if (old && current && old.hash === current.hash && old.mode === current.mode) continue
            const path = `${prefix}${name}`
            const [oldTree, newTree] = [old?.type === "tree", current?.type === "tree"]
            if (oldTree && newTree) await walk(old!.hash, current!.hash, `${path}/`)
            else if (!oldTree && !newTree) paths.push([old && current ? "M" : old ? "D" : "A", path])
            else {
              if (oldTree) await walk(old!.hash, undefined, `${path}/`)
              else if (old) paths.push(["D", path])
              if (newTree) await walk(undefined, current!.hash, `${path}/`)
              else if (current) paths.push(["A", path])
            }
          }
        }
        await walk(await tree(from), await tree(to), "")
        return Supersede.changesOf(from, to, paths)
      })()
      changes.catch(() => known.delete(key))
      known.set(key, changes)
    }
    return changes
  }
}

/** How a run supersedes its checks. */
export const untracedCheckMarker = CIInternal.untracedCheckMarker

export interface SupersedeOptions {
  /** This branch's coordinator (`branchCoordinator`). */
  readonly coordinator: BranchCoordinatorApi
  readonly branch: string
  /** The protected default branch: a new commit never cancels a check there. */
  readonly protected: boolean
  /** What changed between two commits (`artifactsChanges`, or any provider). */
  readonly changes: (from: string, to: string) => Promise<Supersede.CommitChanges>
  /** Another branch's coordinator to predict from when this branch has no trace yet (the default branch). */
  readonly fallback?: BranchCoordinatorApi
  /** `effect-ci-trace` in the workspace image. Default `/usr/local/bin/effect-ci-trace`; without it a
   * check has no trace, so it counts as changed. */
  readonly tracer?: string
  /** How often a running check looks at the branch head, in milliseconds. Default 1000. */
  readonly poll?: number
  /** Which commands are checks. Default: every command of an action nothing consumes, from the
   * run's own plan. A host that plans the project in a Container (its Worker never imports the
   * project's workflow) names them itself. */
  readonly check?: (stepId: string, command: string) => boolean
  /** How often a running check tells its coordinator it is still running, in milliseconds. A run
   * that waits for another run's check stops waiting after four heartbeats with none. Default 15000. */
  readonly heartbeat?: number
  /** Whether a Workflow run has ended (or is gone). A run waiting for another run's check stops
   * waiting as soon as that run ended without the check's result. */
  readonly runEnded?: (run: string) => Promise<boolean>
  /** Push-driven: listen to the coordinator's `BranchEvent`s until the returned stop. A host with
   * this never polls: no head polls, no heartbeats, no waiting-run polls. */
  readonly subscribe?: (listener: (event: BranchEvent) => void) => Promise<() => Promise<void>>
}

/** The coordinator's events, one at a time; `next` resolves undefined once closed. */
const subscription = async (subscribe: NonNullable<SupersedeOptions["subscribe"]>) => {
  const pending: Array<BranchEvent> = []
  let wake: (() => void) | undefined, closed = false
  const stop = await subscribe(event => { pending.push(event); wake?.() })
  return {
    next: async (): Promise<BranchEvent | undefined> => {
      while (!pending.length && !closed) await new Promise<void>(resolve => { wake = resolve })
      return pending.shift()
    },
    close: async () => { closed = true; wake?.(); await stop().catch(() => undefined) },
  }
}

/** `SupersedeOptions` for a run of `repository` at `ref` (`refs/heads/<branch>`), or undefined for a tag or detached run. */
export const branchSupersede = (options: {
  readonly namespace: DurableObjectNamespace
  readonly repository: string
  readonly ref: string | undefined
  readonly defaultBranch: string
  readonly changes: SupersedeOptions["changes"]
  readonly tracer?: string
  readonly poll?: number
  readonly check?: SupersedeOptions["check"]
  readonly heartbeat?: number
  /** The runs' Workflow: a run waiting for another run's check asks it whether that run ended. */
  readonly workflow?: Workflow
}): SupersedeOptions | undefined => {
  const branch = options.ref?.startsWith("refs/heads/") ? options.ref.slice("refs/heads/".length) : undefined
  if (!branch) return undefined
  const isDefault = branch === options.defaultBranch
  return {
    coordinator: branchCoordinator(options.namespace, options.repository, branch),
    branch, protected: isDefault, changes: options.changes,
    ...(isDefault ? {} : { fallback: branchCoordinator(options.namespace, options.repository, options.defaultBranch) }),
    ...(options.tracer ? { tracer: options.tracer } : {}),
    ...(options.poll ? { poll: options.poll } : {}),
    ...(options.check ? { check: options.check } : {}),
    ...(options.heartbeat ? { heartbeat: options.heartbeat } : {}),
    ...(options.workflow ? { runEnded: workflowRunEnded(options.workflow) } : {}),
  }
}

/** A Workflow run ended: complete, errored or terminated, or no such instance. A status it can't
 * read counts as still running: only the heartbeat decides then. */
export const workflowRunEnded = (workflow: Workflow) => async (run: string): Promise<boolean> => {
  let instance: WorkflowInstance
  try { instance = await workflow.get(run) } catch { return true }
  try {
    const { status } = await instance.status()
    return status === "complete" || status === "errored" || status === "terminated"
  } catch { return false }
}

/** One check command, as the runner hands it over. */
export interface SupersededCommand {
  readonly stepId: string
  readonly command: string
  /** The checkout root and the command's folder in the Container. */
  readonly root: string
  readonly cwd: string
  /** This run (Workflow instance) and its commit. */
  readonly run: string
  readonly commit: string
  /** Runs a shell command in the check's Container. */
  readonly execute: (command: string) => Promise<CheckResult>
  /** Reads a file relative to `cwd`, or undefined when it is missing. */
  readonly readFile: (path: string) => Promise<string | undefined>
  /** Stops everything running in the check's Container. */
  readonly interrupt: (reason: string) => Promise<void>
}

const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`
const sleep = (milliseconds: number) => new Promise(resolve => setTimeout(resolve, milliseconds))
const short = Supersede.short

/** The checkout paths a finished, complete trace read, relative to `root`; undefined when it can't be reused. */
export const checkReadsOf = (root: string, cwd: string, trace: RawTrace): CheckReads | undefined => readsOf(root, cwd, trace)

const readsOf = (root: string, cwd: string, trace: RawTrace): CheckReads | undefined => {
  if (trace.exitCode !== 0 || trace.incomplete) return undefined
  const inputs = tracedInputs(root, cwd, trace)
  const reads: CheckReads = {
    files: Object.fromEntries([...inputs.files, ...inputs.lockfiles].map(path => [path, true] as const)),
    dirs: Object.fromEntries(inputs.dirs.map(path => [path, true] as const)),
  }
  return JSON.stringify(reads).length > readsLimit ? undefined : reads
}

/**
 * Waits for another run's attempt to finish. It stops waiting when the attempt is gone, when the run
 * that owns it ended without finishing it, or when its heartbeat stopped: that run died. The attempt
 * is then marked abandoned, so no other run waits for it either.
 */
const waitFor = async (options: SupersedeOptions, attempt: CheckAttempt): Promise<CheckAttempt> => {
  const { coordinator } = options
  if (options.subscribe) {
    // Push-driven: the coordinator sends the attempt once it finished. Its own check's Container
    // reports a lost command as failed, so a dead run's attempt finishes too.
    const events = await subscription(options.subscribe)
    try {
      const now = await coordinator.attempt(attempt.id)
      if (!now) return { ...attempt, state: "cancelled", abandoned: "its attempt is gone" }
      if (now.state !== "running") return now
      for (;;) {
        const event = await events.next()
        if (!event) return { ...now, state: "cancelled", abandoned: "stopped listening" }
        if ("attempt" in event && event.attempt.id === attempt.id && event.attempt.state !== "running") return event.attempt
      }
    } finally { await events.close() }
  }
  const heartbeat = options.heartbeat ?? 15_000
  let done = attempt
  // This run's own clock: when the attempt's heartbeat last changed, and when its run was last asked.
  let beat = attempt.beat, beaten = Date.now(), asked = 0
  const abandon = async (reason: string) => {
    await coordinator.update(attempt.id, { state: "failed", abandoned: reason }).catch(() => undefined)
    return { ...done, state: "failed" as const, abandoned: reason }
  }
  for (;;) {
    if (Date.now() - asked >= heartbeat && options.runEnded) {
      asked = Date.now()
      if (await options.runEnded(done.run).catch(() => false)) {
        // Its last update may have landed just before the run ended.
        const last = await coordinator.attempt(attempt.id)
        if (last && last.state !== "running") return last
        return abandon(`run ${done.run} ended without its result`)
      }
    }
    await sleep(options.poll ?? 1000)
    const next = await coordinator.attempt(attempt.id)
    if (!next) return { ...done, state: "cancelled", abandoned: "its attempt is gone" }
    done = next
    if (done.state !== "running") return done
    if (done.beat !== beat) { beat = done.beat; beaten = Date.now() }
    else if (Date.now() - beaten > 4 * heartbeat) return abandon(`no heartbeat from run ${done.run} for ${Math.round((Date.now() - beaten) / 1000)}s`)
  }
}

/** The exit code a cancelled check reports: 128 + SIGINT, as a shell reports an interrupted command. */
export const supersededExitCode = 130

/**
 * Runs one check command with per-check supersession (see the module comment). Returns its result,
 * an earlier run's result that counts for this commit, or a cancelled result (`supersededExitCode`).
 */
const checkKey = (check: Pick<SupersededCommand, "stepId" | "command" | "cwd">) => JSON.stringify([check.stepId, check.command, check.cwd])
const checkLabel = (check: Pick<SupersededCommand, "stepId" | "command">) => `[${check.stepId}] ${check.command.split("\n")[0]!.slice(0, 120)}`
const checkLog = (options: SupersedeOptions, check: Pick<SupersededCommand, "stepId" | "command" | "commit">) =>
  (line: string) => options.coordinator.log(`${short(check.commit)} ${checkLabel(check)}: ${line}`).catch(() => undefined)

/**
 * The result of an earlier run's passed attempt of this check whose reads this commit didn't
 * change, recorded as counting for this commit; undefined otherwise. What `runSuperseded` reuses
 * first, so a host can ask before it prepares a Container for the check at all.
 */
export const reusedResult = async (options: SupersedeOptions,
  check: Pick<SupersededCommand, "stepId" | "command" | "cwd" | "run" | "commit">): Promise<CheckResult | undefined> => {
  const earlier = await options.coordinator.latest(checkKey(check), check.run)
  if (earlier?.state !== "passed" || !earlier.result) return undefined
  if (Supersede.changedInput(earlier.reads, await options.changes(earlier.commit, check.commit)) !== undefined) return undefined
  await options.coordinator.update(earlier.id, { countFor: check.commit })
  await checkLog(options, check)(`passed on ${short(earlier.commit)}, counts for ${short(check.commit)}: inputs unchanged, reused`)
  return earlier.result
}

export const runSuperseded = async (options: SupersedeOptions, check: SupersededCommand): Promise<CheckResult> => {
  const { coordinator } = options
  const key = checkKey(check)
  const label = checkLabel(check)
  const say = checkLog(options, check)

  // An earlier run's attempt that counts for this commit.
  const earlier = await coordinator.latest(key, check.run)
  if (earlier && (earlier.state === "passed" || earlier.state === "running")) {
    const changes = await options.changes(earlier.commit, check.commit)
    if (earlier.state === "passed") {
      const input = earlier.result ? Supersede.changedInput(earlier.reads, changes) : "its result"
      if (input === undefined) {
        await coordinator.update(earlier.id, { countFor: check.commit })
        await say(`passed on ${short(earlier.commit)}, counts for ${short(check.commit)}: inputs unchanged, reused`)
        return earlier.result!
      }
      await say(`passed on ${short(earlier.commit)}; ${short(check.commit)} changed '${input}': running on ${short(check.commit)}`)
    } else {
      const predicted = Supersede.changedInput(earlier.prediction, changes)
      if (predicted === undefined) {
        await say(`running on ${short(earlier.commit)}, inputs unchanged: waiting for its result`)
        const done = await waitFor(options, earlier)
        const read = done.abandoned ? `stopped waiting: ${done.abandoned}`
          : done.state === "passed" && done.result ? Supersede.changedInput(done.reads, changes)
          : done.state === "passed" ? "it passed without a result" : `it ${done.state}`
        if (read === undefined) {
          await coordinator.update(done.id, { countFor: check.commit })
          await say(`passed on ${short(done.commit)}, counts for ${short(check.commit)}: inputs unchanged`)
          return done.result!
        }
        await say(`on ${short(done.commit)} ${done.state === "passed" && done.result && !done.abandoned ? `read '${read}', which ${short(check.commit)} changed` : read}: running on ${short(check.commit)}`)
      } else {
        await say(`running on ${short(earlier.commit)}, but ${short(check.commit)} changed '${predicted}': running on ${short(check.commit)}`)
      }
    }
  } else if (earlier) await say(`${earlier.state} on ${short(earlier.commit)}${earlier.cancelled ? ` (superseded by ${short(earlier.cancelled.by)})` : ""}: running on ${short(check.commit)}`)

  // Run it here, traced, and watch the branch for newer commits.
  const prediction = await coordinator.last(key) ?? await options.fallback?.last(key)
  const id = `${check.run}\n${key}`
  await coordinator.start({ id, key, label, run: check.run, commit: check.commit, ...(prediction ? { prediction } : {}), state: "running", countsFor: [], beat: Date.now() })
  await say(`running on ${short(check.commit)}, ${prediction ? `predicted reads: ${Object.keys(prediction.files).slice(0, 3).map(path => `'${path}'`).join(", ")}` : "no trace yet"}`)
  const tracer = options.tracer ?? "/usr/local/bin/effect-ci-trace"
  const tracePath = `.effect-ci/cache/supersede-${crypto.randomUUID()}.json`
  // A check that can't run under a tracer (it starts its own) runs as is: no reads, so it counts as changed.
  const traced = check.command.includes(untracedCheckMarker) ? `/bin/sh -c ${quote(check.command)}`
    : `if [ -x ${quote(tracer)} ]; then mkdir -p .effect-ci/cache && EFFECT_CI_TRACED=1 ${quote(tracer)} ${quote(tracePath)} /bin/sh -c ${quote(check.command)}; ` +
    `else /bin/sh -c ${quote(check.command)}; fi`
  let current = check.commit
  let finished = false
  let beat = Date.now()
  /** A new branch head: the check keeps running for it, or it is superseded. */
  const consider = async (head: string | undefined): Promise<{ readonly head: string; readonly input: string } | undefined> => {
    if (finished || !head || head === current || head === check.commit) return undefined
    if (options.protected) {
      await say(`${short(head)} landed on ${options.branch}, the protected branch: never cancelled, keeps running for ${short(check.commit)}`)
    } else {
      const input = Supersede.changedInput(prediction, await options.changes(current, head))
      if (input !== undefined) return { head, input }
      await coordinator.update(id, { countFor: head })
      await say(`${short(head)} landed on ${options.branch}, inputs unchanged: keeps running for ${short(head)}`)
    }
    current = head
    return undefined
  }
  const events = options.subscribe ? await subscription(options.subscribe) : undefined
  const watching = events ? (async () => {
    // A push before this check subscribed: the head, read once.
    const superseded = await consider(await coordinator.head().catch(() => undefined))
    if (superseded) return superseded
    for (let event = await events.next(); event; event = await events.next()) {
      const superseded = "head" in event ? await consider(event.head) : undefined
      if (superseded) return superseded
    }
    return undefined
  })() : (async (): Promise<{ readonly head: string; readonly input: string } | undefined> => {
    while (!finished) {
      await sleep(options.poll ?? 1000)
      // Still running it: a run waiting for this result knows it is alive.
      if (!finished && Date.now() - beat >= (options.heartbeat ?? 15_000)) {
        beat = Date.now()
        await coordinator.update(id, { beat }).catch(() => undefined)
      }
      const superseded = await consider(await coordinator.head().catch(() => undefined))
      if (superseded) return superseded
    }
    return undefined
  })()
  const running = check.execute(traced)
  const outcome = await Promise.race([
    running.then(result => ({ result }), (error: unknown) => ({ error })),
    watching.then(superseded => superseded ? { superseded } : new Promise<never>(() => {})),
  ])
  finished = true
  await events?.close()
  if ("superseded" in outcome) {
    const { head, input } = outcome.superseded
    running.catch(() => undefined)
    await check.interrupt(`Superseded by ${head}`).catch(() => undefined)
    const reason = `superseded by ${short(head)}: '${input}' changed, cancelled; the run for ${short(head)} reruns it`
    await coordinator.update(id, { state: "cancelled", cancelled: { by: head, input } })
    await say(reason)
    return { exitCode: supersededExitCode, stdout: "", stderr: `effect-ci: ${reason}\n` }
  }
  if ("error" in outcome) {
    await coordinator.update(id, { state: "failed" })
    throw outcome.error
  }
  const { result } = outcome
  let trace: RawTrace | undefined
  try {
    const text = await check.readFile(tracePath)
    trace = text ? JSON.parse(text) as RawTrace : undefined
  } catch { trace = undefined }
  const reads = trace ? readsOf(check.root, check.cwd, trace) : undefined
  const passed = result.exitCode === 0
  await coordinator.update(id, { state: passed ? "passed" : "failed", ...(reads ? { reads } : {}), result })
  if (!reads) await say(`${passed ? "passed" : "failed"} untraced: ${trace ? trace.incomplete ?? "nothing read in the checkout" : "no trace"}`)
  if (passed && current !== check.commit) {
    // Commits landed while it ran: check its real reads against everything they changed.
    const input = Supersede.changedInput(reads, await options.changes(check.commit, current))
    await say(input === undefined
      ? `passed on ${short(check.commit)}, counts for ${short(current)}: inputs unchanged`
      : `passed on ${short(check.commit)}; read '${input}', which ${short(current)} changed: the run for ${short(current)} reruns it`)
  } else await say(`${passed ? "passed" : `failed (exit ${result.exitCode})`} on ${short(check.commit)}`)
  return result
}
