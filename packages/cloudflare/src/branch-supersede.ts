/**
 * Supersede per check, by inputs, on Cloudflare: one Workflow run per pushed commit, and one
 * `BranchCoordinator` Durable Object per repository and branch that the runs share.
 *
 * - A run announces its commit to its branch's coordinator when it starts. The branch head moves.
 * - A check (a command in an action nothing else consumes) runs traced in its Container. While it
 *   runs, its Container listens to the coordinator's events (`BranchEvent`), never polling. When a
 *   newer commit changed what it read last time (its prediction), it is cancelled; otherwise it
 *   keeps running, and its result counts for the newer commit too. The protected default branch
 *   never cancels.
 * - Before running a check, a run looks for the last answer it gave on the same content: whatever ran on
 *   other content since, a pass is reused (`foundBefore`). A check that may have shipped something, or that
 *   comes after one, goes by the order too (`byContent`): after a commit and its revert it runs again. An attempt still in flight whose prediction the
 *   change didn't touch is waited for, and its real reads are checked once it finishes. Anything
 *   else runs here.
 *
 * The decisions are `@effect-ci/ci/supersede`'s (#555): the same `changedInput`, over changes from
 * an Artifacts tree walk instead of `git diff`.
 */
import { cacheVariables, fillCommand, type SharedTasks } from "./shared-tasks.ts"
import { createHmac } from "node:crypto"
import * as Supersede from "@effect-ci/ci/supersede"
import * as CIInternal from "@effect-ci/ci/internal"
import { rawTrace } from "@effect-ci/ci/trace"
import { checkoutBefore, describeCheckout, endLook, installTracePath, keptReads, readsFile, noTrace, sayTooMany, startLook, summarizer, summaryOf, tooManyFiles } from "./check-reads.ts"
import { changedRead, unpackReads, withReads, type PackedReads } from "./packed-reads.ts"
import { broughtPath, buildFile } from "@effect-ci/ci/kept-build"
import { followTrace } from "./trace-links.ts"
import { sharedKey } from "./shared-key.ts"

export interface CheckResult {
  readonly exitCode: number
  readonly stdout: string
  readonly stderr: string
}

/** What a check was given, by name: its secrets, what the run's questions answered (`answerName`), and the plain variables it
 * read. Each value only as the host's keyed hash (`BranchState.seal`), null for none. */
export type CheckVariables = Readonly<Record<string, { readonly secret: boolean; readonly seen: string | null }>>
/** The name of what `CI.always` step `id` answered. No variable's: those have no colon. */
const answerName = (id: string) => `answer:${id}`
const answersIn = (variables: CheckVariables | undefined) => Object.keys(variables ?? {}).filter(name => name.startsWith(answerName("")))

/** What an install of a commit's dependencies depends on: its hash, which is part of `environment`, and each file it is made from
 * with a hash of its own, to name the one that changed. */
export interface InstalledFrom { readonly key: string; readonly made: Readonly<Record<string, string>> }

/** Why a check ran, only where the host knows it for certain: shown, and never part of a decision. */
export interface Because {
  /** `first-run`: no run of it before, on its branch or the default branch. `not-reusable`: a pass exists, and `name` says why it
   * doesn't count. `superseded`: a newer commit stopped its last run, on commit `name`. */
  readonly reason: "inputs-changed" | "setting-changed" | "failed-before" | "superseded" | "first-run" | "always" | "asks-approval" | "forced" | "not-reusable"
  /** At most three, the one that decided first. A folder ends in `/`. */
  readonly files?: ReadonlyArray<string>
  /** The one file in `files` appeared or went. */
  readonly is?: "new" | "gone"
  /** What changed or stands in the way, by name: never a value. */
  readonly name?: string
  /** The two versions, for the host's own (`name: "effect-ci"`). */
  readonly from?: string
  readonly to?: string
}

/** The files a passed check wrote, as its host keeps them, for a check that starts with it (kept-build.ts). */
export interface KeptFiles {
  readonly key: string
  /** The SHA-256 of what the host itself read from the check's Container. */
  readonly hash: string
  readonly size: number
  readonly at: number
  /** A hash of its commands, as the plan had them (`CIInternal.keptWorkMark`). */
  readonly work: string
  /** Every variable it read or declared, none of them a secret it was given. */
  readonly variables: CheckVariables
}

/** One run of one check command on one commit. */
export interface CheckAttempt {
  readonly id: string
  /** The check: action, command and folder. */
  readonly key: string
  /** Its action and folder, the same for every image and command it ever ran with. */
  readonly step: string
  readonly label: string
  /** The Workflow instance that runs it. */
  readonly run: string
  readonly commit: string
  /** The reads it is expected to make: the check's last trace on this branch (or the default branch). */
  readonly prediction?: PackedReads
  readonly state: "running" | "passed" | "failed" | "cancelled"
  /** Newer commits it keeps running for: their changes left its inputs alone. */
  readonly countsFor: ReadonlyArray<string>
  readonly reads?: PackedReads
  /** The exact versions of the tools it ran with, by name, as its Container said (`ReadsSummary.tools`). Only shown: its pass
   * counts whatever they are, as `key` holds those the project declares. */
  readonly tools?: Readonly<Record<string, string>>
  /** What an install of its commit's dependencies depends on. */
  readonly installed?: InstalledFrom
  /** The Effect CI version of the host that ran it. */
  readonly version?: string
  /** Why it ran. Absent: not known. */
  readonly because?: Because
  /** The commit whose run this pass is, when another's was taken for this one. */
  readonly from?: string
  /** Absent: it was given none, or it ran before the host kept them. */
  readonly variables?: CheckVariables
  /** Its CLI said which plain variables it read: they are in `variables`. Without that its pass counts for no other run. */
  readonly reported?: true
  readonly result?: CheckResult
  readonly files?: KeptFiles | { readonly no: string }
  /** When it started. */
  readonly at?: number
  readonly cancelled?: { readonly by: string; readonly input: string }
  /** The last of the branch's runs (`since`) it is known to count for: its own, or a later one that reused it. */
  readonly through?: number
  /** It waits for the step's attempts before it (`ahead`), so none of them runs alongside it. */
  readonly inTurn?: true
  /** Another run of its step was still going while it ran: which of them shipped last is unknown. */
  readonly overlapped?: true
  /** An earlier landing's pass, taken over by a queue candidate or a new branch: the check never ran on this commit. */
  readonly reused?: true
  /** The Object whose Container runs it (`WorkspaceContainer.stopCheck`). */
  readonly container?: string
  /** Why a waiting run stopped waiting for it: its run ended without its result. */
  readonly abandoned?: string
}

/** The coordinator's RPC surface, as a runner calls it. */
export interface BranchCoordinatorApi {
  /** `replaced`: the branch's commit before it. Told of that one later, the branch doesn't go back to it. */
  push(commit: string, replaced?: string): Promise<string | undefined>
  head(): Promise<string | undefined>
  last(key: string): Promise<PackedReads | undefined>
  /** The newest attempt at `key` by another run. `ended`: that passed or failed, as one that still runs or was stopped says nothing of the check. */
  latest(key: string, run: string, ended?: boolean): Promise<CheckAttempt | undefined>
  /** The attempts at `key` by other runs that passed or failed, newest first. One that was stopped says nothing of the check. */
  answers(key: string, run: string): Promise<ReadonlyArray<CheckAttempt>>
  attempt(id: string): Promise<CheckAttempt | undefined>
  /** The steps `run` left to a commit that landed later and passed them first, with that commit. */
  replaced(run: string): Promise<Readonly<Record<string, string>>>
  /** `run`'s check waits for another run, and why; null once it doesn't. */
  waits(run: string, stepId: string, why: string | null): Promise<void>
  /** The checks of `run` that wait for another run: for which one, and how to go on. */
  waiting(run: string): Promise<ReadonlyArray<string>>
  /** Sends the run that waits for attempt `id` an event once that ended (`waits` says so until then). False: it already has. */
  tell(id: string, waiter: Waiter): Promise<boolean>
  /** The attempt of the same step that started before attempt `id` and still runs. */
  ahead(id: string): Promise<CheckAttempt | undefined>
  /** The first of `commits` that passed `step`, or that a pass of it counts for. */
  passedFor(step: string, commits: ReadonlyArray<string>): Promise<string | undefined>
  /** Whether `step` ever ran here, with any command and image. */
  ran(step: string): Promise<boolean>
  /** The step's last attempt by another run than `run`, whatever image and command it had. */
  previous(step: string, run: string): Promise<CheckAttempt | null | undefined>
  /** The commits the branch ran since attempt `id`, and the newest run's number. Undefined when its pass
   * can't count: another run of its step went alongside it or after it, or too many commits ran since.
   * What run `asking` itself did of the step since doesn't count: it stopped to ask for an approval. */
  since(id: string, asking?: string): Promise<{ readonly commits: ReadonlyArray<string>; readonly through: number } | undefined>
  start(attempt: CheckAttempt): Promise<void>
  update(id: string, patch: AttemptPatch): Promise<void>
  /** Keeps an attempt that ended elsewhere among the answers at its key (`SupersedeOptions.shared`). */
  keep(attempt: CheckAttempt): Promise<void>
  log(line: string): Promise<void>
  timeline(): Promise<ReadonlyArray<string>>
  /** Push-driven supersession: the coordinator sends `watcher` (a WorkspaceContainer's id) a
   * `BranchEvent` on each new head and each attempt that finished. */
  watch(watcher: string): Promise<void>
  unwatch(watcher: string): Promise<void>
  /** A run ended: its attempts still running never report. Their Containers are stopped, then they fail,
   * abandoned, so runs waiting for them run the checks themselves. One that takes turns and whose Container
   * can't be confirmed stopped keeps its turn: its command may still be shipping. */
  ended(run: string): Promise<ReadonlyArray<CheckAttempt>>
}

/** Hashes values with a key only it holds (`BranchState.seal`). */
export interface VariableSeal {
  seal(values: Readonly<Record<string, string | null>>): Promise<Record<string, string | null>>
}

/** A run whose check waits for another run's attempt with no Container, why, and the event it goes on at. */
export interface Waiter { readonly run: string; readonly stepId: string; readonly why: string; readonly event: string }

/** What a coordinator pushes to its watchers: the branch moved, or an attempt finished. */
export type BranchEvent = { readonly head: string } | { readonly attempt: CheckAttempt }

/** What a run changes on an attempt: its outcome, or a newer commit it counts for. */
export type AttemptPatch = Partial<Pick<CheckAttempt, "state" | "reads" | "variables" | "reported" | "result" | "cancelled" | "abandoned" | "through" | "files">> & { readonly countFor?: string }

/** Results kept per attempt. A Durable Object value holds at most 2 MB. */
const outputLimit = 32 * 1024
const keptAttempts = 20
const keptRuns = 50
/** How many landings back a queued commit looks for a check's last pass: one read each. */
const landingsLimit = 20

const capped = (result: CheckResult): CheckResult => ({
  exitCode: result.exitCode,
  stdout: result.stdout.length > outputLimit ? result.stdout.slice(-outputLimit) : result.stdout,
  stderr: result.stderr.length > outputLimit ? result.stderr.slice(-outputLimit) : result.stderr,
})

/** A run asks whether the one before it still runs as it starts to wait, and tells everyone waiting. */
const howToGoOn = "If someone stopped that run, start this step again: both go on"
/** A run in an image of its own is `<run>:<image>`. */
const ownRun = (run: string) => run.replace(/:.*$/, "")
/** An attempt's id is `<run>\n<key>`. */
const runOf = (id: string) => id.split("\n")[0]!
/** A step's last attempt is now `id`; `before` is the last one of another run. */
const lastOf = (step: { readonly last?: string; readonly before?: string }, id: string) =>
  ({ last: id, before: step.last !== undefined && runOf(step.last) !== runOf(id) ? step.last : step.before })

/**
 * A branch's state (the `BranchCoordinator` Durable Object keeps one per repository and branch):
 * the branch head, every check attempt the branch's runs made, each check's last trace, and a
 * timeline of the decisions.
 */
export class BranchState implements Omit<BranchCoordinatorApi, "watch" | "unwatch">, VariableSeal {
  readonly storage: Pick<DurableObjectStorage, "get" | "put" | "delete" | "list">
  readonly #stop: (container: string, reason: string) => Promise<void>
  /** `stop` returns once nothing runs in the attempt's Container, and throws when it can't tell. */
  constructor(storage: Pick<DurableObjectStorage, "get" | "put" | "delete" | "list">, stop: (container: string, reason: string) => Promise<void> = async () => {}) {
    this.storage = storage
    this.#stop = stop
  }

  /** Moves the branch head to `commit`, unless the head was already there before (a late start). */
  async push(commit: string, replaced?: string): Promise<string | undefined> {
    if (replaced && !await this.storage.get(`seen:${replaced}`)) await this.storage.put(`seen:${replaced}`, Date.now())
    const previous = await this.storage.get<string>("head")
    // Every run in order, an older commit's rerun too.
    const { count, commits } = await this.#runs()
    if (commits.at(-1) !== commit) await this.storage.put("runs", { count: count + 1, commits: [...commits, commit].slice(-keptRuns) })
    if (previous === commit || await this.storage.get(`seen:${commit}`)) return previous
    await this.storage.put({ head: commit, [`seen:${commit}`]: Date.now() })
    await this.log(`${Supersede.short(commit)} pushed${previous ? ` after ${Supersede.short(previous)}` : ""}`)
    return previous
  }

  /** The branch's last runs' commits, oldest first, and how many it ever had. */
  async #runs(): Promise<{ readonly count: number; readonly commits: ReadonlyArray<string> }> {
    return await this.storage.get("runs") ?? { count: 0, commits: [] }
  }

  async since(id: string, asking?: string) {
    const attempt = await this.attempt(id), through = attempt?.through
    if (!attempt || attempt.overlapped) return undefined
    const { last, before } = await this.#step(attempt.step)
    if ((asking !== undefined && last !== undefined && runOf(last) === asking ? before : last) !== id) return undefined
    const { count, commits } = await this.#runs()
    if (through === undefined || count - through > commits.length) return undefined
    return { commits: commits.slice(commits.length - (count - through)), through: count }
  }

  /** A step's attempts still running, oldest first, the last one that started or ended, the last one of
   * another run before it, and the last commits that passed it. */
  async #step(step: string): Promise<{ readonly running: ReadonlyArray<string>; readonly last?: string; readonly before?: string; readonly passed: ReadonlyArray<string> }> {
    return await this.storage.get(`step:${step}`) ?? { running: [], passed: [] }
  }

  async replaced(run: string): Promise<Readonly<Record<string, string>>> {
    const attempts = [...(await this.storage.list<CheckAttempt>({ prefix: "attempt:" })).values()]
    return Object.fromEntries(attempts.flatMap(({ run: by, state, inTurn, cancelled, step }) =>
      ownRun(by) === run && state === "cancelled" && inTurn && cancelled ? [[(JSON.parse(step) as [string, string])[1], cancelled.by]] : []))
  }

  async waits(run: string, stepId: string, why: string | null): Promise<void> {
    if (why === null) await this.storage.delete(`waits:${run}\n${stepId}`)
    else await this.storage.put(`waits:${run}\n${stepId}`, `${stepId}: ${why}`)
  }

  async waiting(run: string): Promise<ReadonlyArray<string>> {
    return [...(await this.storage.list<string>({ prefix: `waits:${run}` })).entries()].flatMap(([key, why]) => ownRun(key.slice(6).split("\n")[0]!) === run ? [why] : [])
  }

  async tell(id: string, waiter: Waiter): Promise<boolean> {
    if ((await this.attempt(id))?.state !== "running") return false
    const others = (await this.waiters(id)).filter(({ run, stepId }) => run !== waiter.run || stepId !== waiter.stepId)
    await this.storage.put(`waiters:${id}`, [...others, waiter])
    await this.waits(waiter.run, waiter.stepId, waiter.why)
    return true
  }

  /** Who waits for attempt `id`. */
  async waiters(id: string): Promise<ReadonlyArray<Waiter>> { return await this.storage.get(`waiters:${id}`) ?? [] }

  /** They were told that attempt `id` ended. */
  async told(id: string): Promise<void> {
    for (const { run, stepId } of await this.waiters(id)) await this.waits(run, stepId, null)
    await this.storage.delete(`waiters:${id}`)
  }

  async ahead(id: string): Promise<CheckAttempt | undefined> {
    const attempt = await this.attempt(id), first = attempt && (await this.#step(attempt.step)).running[0]
    return first === undefined || first === id ? undefined : this.attempt(first)
  }

  async passedFor(step: string, commits: ReadonlyArray<string>): Promise<string | undefined> {
    const { passed } = await this.#step(step)
    return commits.find(commit => passed.includes(commit))
  }

  async ran(step: string): Promise<boolean> {
    return (await this.#step(step)).last !== undefined
  }

  async previous(step: string, run: string): Promise<CheckAttempt | null | undefined> {
    const { last, before } = await this.#step(step), id = last !== undefined && runOf(last) === run ? before : last
    return id === undefined ? undefined : await this.attempt(id) ?? null
  }

  async head(): Promise<string | undefined> {
    return this.storage.get<string>("head")
  }

  async last(key: string): Promise<PackedReads | undefined> {
    return this.storage.get<PackedReads>(`last:${key}`)
  }

  async latest(key: string, run: string, ended = false): Promise<CheckAttempt | undefined> {
    const ids = await this.storage.get<ReadonlyArray<string>>(`attempts:${key}`) ?? []
    for (const id of [...ids].reverse()) {
      const attempt = await this.storage.get<CheckAttempt>(`attempt:${id}`)
      if (attempt && attempt.run !== run && !(ended && (attempt.state === "cancelled" || attempt.state === "running"))) return attempt
    }
    return undefined
  }

  async answers(key: string, run: string): Promise<ReadonlyArray<CheckAttempt>> {
    const ids = await this.storage.get<ReadonlyArray<string>>(`attempts:${key}`) ?? []
    const attempts = await Promise.all([...ids].reverse().map(id => this.storage.get<CheckAttempt>(`attempt:${id}`)))
    return attempts.filter(attempt => attempt !== undefined && attempt.run !== run && !attempt.abandoned && (attempt.state === "passed" || attempt.state === "failed")) as ReadonlyArray<CheckAttempt>
  }

  async attempt(id: string): Promise<CheckAttempt | undefined> {
    return this.storage.get<CheckAttempt>(`attempt:${id}`)
  }

  async start(attempt: CheckAttempt): Promise<void> {
    const ids = (await this.storage.get<ReadonlyArray<string>>(`attempts:${attempt.key}`) ?? []).filter(id => id !== attempt.id)
    const kept = [...ids, attempt.id]
    const dropped = kept.slice(0, -keptAttempts)
    // From its own run on: a newer commit's run may have shipped before this one started.
    const { count, commits } = await this.#runs()
    const through = count - commits.length + commits.lastIndexOf(attempt.commit) + 1
    const step = await this.#step(attempt.step), running = step.running.filter(id => id !== attempt.id)
    let overlapped = false
    for (const id of running) {
      const other = await this.attempt(id)
      if (!other || other.inTurn && attempt.inTurn) continue
      overlapped = true
      await this.storage.put(`attempt:${id}`, { ...other, overlapped })
    }
    await this.storage.put({ [`step:${attempt.step}`]: { passed: step.passed, running: [...running, attempt.id], ...lastOf(step, attempt.id) },
      [`attempt:${attempt.id}`]: { ...attempt, through, ...(overlapped ? { overlapped } : {}) }, [`attempts:${attempt.key}`]: kept.slice(-keptAttempts) })
    if (dropped.length) await this.storage.delete(dropped.map(id => `attempt:${id}`))
  }

  async keep(attempt: CheckAttempt): Promise<void> {
    const ids = [...(await this.storage.get<ReadonlyArray<string>>(`attempts:${attempt.key}`) ?? []).filter(id => id !== attempt.id), attempt.id], dropped = ids.slice(0, -keptAttempts)
    await this.storage.put({ [`attempt:${attempt.id}`]: { ...attempt, ...(attempt.result ? { result: capped(attempt.result) } : {}) }, [`attempts:${attempt.key}`]: ids.slice(-keptAttempts) })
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
    const ended = rest.state !== undefined && rest.state !== "running"
    if (ended || countFor) {
      const step = await this.#step(attempt.step)
      const passed = next.state === "passed" ? [ended ? attempt.commit : countFor!] : []
      await this.storage.put(`step:${attempt.step}`, { passed: [...step.passed, ...passed].slice(-keptRuns),
        ...(ended ? { running: step.running.filter(other => other !== id), ...lastOf(step, id) } : { running: step.running, last: step.last, before: step.before }) })
    }
    // A passing, completely traced run predicts the check's next reads.
    if (next.state === "passed" && rest.reads) await this.storage.put(`last:${attempt.key}`, rest.reads)
  }

  async ended(run: string): Promise<ReadonlyArray<CheckAttempt>> {
    const waits = [...(await this.storage.list({ prefix: `waits:${run}\n` })).keys()]
    if (waits.length) await this.storage.delete(waits)
    const running = [...(await this.storage.list<CheckAttempt>({ prefix: "attempt:" })).values()].filter(attempt => attempt.run === run && attempt.state === "running")
    const ended = await Promise.all(running.map(async ({ id, label, container, inTurn }) => {
      try { if (container) await this.#stop(container, `Run ${run} ended`) }
      catch (error) {
        await this.log(`${label}: run ${run} ended, but its Container may still run: ${String(error).slice(0, 200)}`)
        if (inTurn) return []
      }
      // Stopping it can make its own Object report it first.
      if ((await this.attempt(id))?.state === "running") await this.update(id, { state: "failed", abandoned: `run ${run} ended without its result` })
      return [(await this.attempt(id))!]
    }))
    return ended.flat()
  }

  /** Values by this Object's own key, unset ones as null. The key never leaves it. */
  async seal(values: Readonly<Record<string, string | null>>): Promise<Record<string, string | null>> {
    let key = await this.storage.get<string>("variableKey")
    if (!key) await this.storage.put({ variableKey: key = `${crypto.randomUUID()}${crypto.randomUUID()}` })
    return Object.fromEntries(Object.entries(values).map(([name, value]) =>
      [name, value === null ? null : createHmac("sha256", key).update(JSON.stringify([name, value])).digest("hex")]))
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

/** The coordinator for `repository`'s `branch`. Named by what made its records, then by each part on
 * its own: whatever a branch is called, it never names a merge queue candidate's (queueCoordinator). */
export const branchCoordinator = (namespace: DurableObjectNamespace, repository: string, branch: string): BranchCoordinatorApi =>
  namespace.getByName(sharedKey("branch", repository, branch)) as unknown as BranchCoordinatorApi

/** The coordinator of one merge queue candidate: `commit`, waiting to land on `repository`'s `base`. */
export const queueCoordinator = (namespace: DurableObjectNamespace, repository: string, base: string, commit: string): BranchCoordinatorApi =>
  namespace.getByName(sharedKey("queue", repository, base, commit)) as unknown as BranchCoordinatorApi

/** What the checks of `repository` last found, on any branch and in the merge queue (`SupersedeOptions.shared`). */
export const sharedAnswers = (namespace: DurableObjectNamespace, repository: string): Pick<BranchCoordinatorApi, "answers" | "keep" | "update"> =>
  namespace.getByName(sharedKey("answers", repository)) as unknown as BranchCoordinatorApi

/** The Object that hashes a repository's values, the same for its branches and merge queue. */
export const variableSeal = (namespace: DurableObjectNamespace, repository: string): VariableSeal =>
  namespace.getByName(sharedKey("variables", repository)) as unknown as VariableSeal

/** Git objects are content-addressed: one read per isolate serves every check and run after it
 * (each check builds its own diff). Bounded: the oldest go first past `sharedLimit`. */
const sharedLimit = 20_000
const shared = new Map<string, Promise<unknown>>()
const sharedRead = <A>(key: string, read: () => Promise<A>): Promise<A> => {
  let found = shared.get(key) as Promise<A> | undefined
  if (found) {
    shared.delete(key)
    shared.set(key, found)
    return found
  }
  found = read()
  found.catch(() => shared.delete(key))
  shared.set(key, found)
  for (const oldest of shared.keys()) {
    if (shared.size <= sharedLimit) break
    shared.delete(oldest)
  }
  return found
}
type ArtifactHandle = Awaited<ReturnType<Artifacts["get"]>>
type TreeEntry = { readonly name: string; readonly hash: string; readonly mode: string; readonly type: string }
/** Artifacts lacks an object a commit names: what changed there isn't known. */
class NotInArtifacts extends Error {}
const sharedTree = (repo: string, hash: string, handle: () => Promise<ArtifactHandle>) =>
  sharedRead(`${repo}\ntree\n${hash}`, async () => {
    const entries = await (await handle()).readTree(hash)
    // Only Git's empty tree has none.
    if (!entries?.length && hash !== "4b825dc642cb6eb9a060e54bf8d69288fbee4904") throw new NotInArtifacts(`Tree ${hash} is not in ${repo}`)
    return (entries ?? []) as ReadonlyArray<TreeEntry>
  })
const sharedRoot = (repo: string, commit: string, handle: () => Promise<ArtifactHandle>) =>
  sharedRead(`${repo}\ncommit\n${commit}`, async () => {
    const read = await (await handle()).readCommit(commit)
    if (!read) throw new NotInArtifacts(`Commit ${commit} is not in ${repo}`)
    return read.treeHash
  })
/** `commit`'s files, as Artifacts names them: never as a push, the CLI or a Container says. */
export const artifactsTree = async (artifacts: Artifacts, repo: string, commit: string): Promise<string> => {
  let opened: Promise<ArtifactHandle> | undefined
  try { return await sharedRoot(repo, commit, () => opened ??= artifacts.get(repo)) }
  finally { (await opened?.catch(() => undefined))?.[Symbol.dispose]?.() }
}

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
        let opened: Promise<ArtifactHandle> | undefined
        const handle = () => opened ??= artifacts.get(repo)
        try {
          const tree = (commit: string) => sharedRoot(repo, commit, handle)
          const paths: Array<Supersede.ChangedPath> = []
          const walk = async (left: string | undefined, right: string | undefined, prefix: string): Promise<void> => {
            const read = async (hash: string | undefined) => hash
              ? new Map((await sharedTree(repo, hash, handle)).map(entry => [entry.name, entry] as const)) : new Map<string, TreeEntry>()
            const [before, after] = await Promise.all([read(left), read(right)])
            for (const name of new Set([...before.keys(), ...after.keys()])) {
              const [old, current] = [before.get(name), after.get(name)]
              if (old && current && old.hash === current.hash && old.mode === current.mode) continue
              const path = `${prefix}${name}`
              const [oldTree, newTree] = [old?.type === "tree", current?.type === "tree"]
              // A folder on both sides didn't change itself. One that appeared or went did: a check may have looked for it.
              const status = !old ? "A" : !current ? "D" : old.type === current.type && old.mode === current.mode ? "M" : "T"
              if (!oldTree || !newTree) paths.push(!old && newTree || !current && oldTree ? [status, path, "folder"] : [status, path])
              if (oldTree || newTree) await walk(oldTree ? old!.hash : undefined, newTree ? current!.hash : undefined, `${path}/`)
            }
          }
          await walk(await tree(from), await tree(to), "")
          return Supersede.changesOf(from, to, paths)
        } catch (error) {
          if (!(error instanceof NotInArtifacts)) throw error
          console.warn("[supersede] changes not known", String(error))
          known.delete(key)
          return { from, to, files: new Set<string>(), dirs: new Set<string>(), unknown: true as const }
        } finally { if (opened) (await opened.catch(() => undefined))?.[Symbol.dispose]?.() }
      })()
      changes.catch(() => known.delete(key))
      known.set(key, changes)
    }
    return changes
  }
}

export const untracedCheckMarker = CIInternal.untracedCheckMarker
export const alwaysCheckMarker = CIInternal.alwaysCheckMarker

/** How a run supersedes its checks. */
export interface SupersedeOptions {
  /** This branch's coordinator (`branchCoordinator`). */
  readonly coordinator: BranchCoordinatorApi
  readonly branch: string
  /** The protected default branch: a new commit never cancels a check there. */
  readonly protected: boolean
  /** What changed between two commits (`artifactsChanges`, or any provider). */
  readonly changes: (from: string, to: string) => Promise<Supersede.CommitChanges>
  /** What the repository's checks last found, whichever branch or queued commit they ran for (`sharedAnswers`). Only of checks whose answer
   * belongs to the content they read (`byContent`): none that may ship something, or that comes after one. */
  readonly shared?: Pick<BranchCoordinatorApi, "answers" | "keep" | "update">
  /** Another branch's coordinator to predict from when this branch has no trace yet (the default branch). */
  readonly fallback?: BranchCoordinatorApi
  /** A branch other than the default one: whether `run` is the default branch's own push run of `commit`,
   * which landed there. Only such a pass counts for a check this branch never ran (`mainResult`). */
  readonly mainRun?: (run: string, commit: string) => Promise<boolean>
  /** The default branch's own run of a commit its merge queue landed: the queue candidate's
   * coordinator. Its pass of exactly this commit is what landed it, so it counts here. */
  readonly landedFrom?: BranchCoordinatorApi
  /** That run, of a commit that landed before any check of it: the default branch has no merge queue. */
  readonly landedFirst?: boolean
  /** A merge queue run: the coordinators of the candidates that landed before it, newest first.
   * A pass there counts here when the check's inputs are unchanged since. */
  readonly landings?: () => Promise<ReadonlyArray<{ readonly commit: string; readonly coordinator: BranchCoordinatorApi }>>
  /** A branch other than the default one: the same, with this run's commit if it landed (`mainResult`). */
  readonly mainLandings?: SupersedeOptions["landings"]
  /** A merge queue run: the coordinator of the branch its commit, or one with the very same files, was pushed to, and the runs the host itself
   * started for that push; or `commit`'s, an earlier one. Only a check one of them ran on this very commit, or on one with
   * the very same files, counts here (`pushedResult`). */
  readonly pushed?: (commit?: string) => Promise<{ readonly coordinator: BranchCoordinatorApi; readonly runs: ReadonlyArray<string> } | undefined>
  /** Whether a run still goes; it throws when it can't tell. One stopped from outside (a dashboard, `cf`)
   * never says that it ended. */
  readonly alive?: (run: string) => Promise<boolean>
  /** The default branch: the commits that landed on it, newest first. A check that is granted a secret can
   * ship something, so there they take turns, and an older commit's never runs once a newer one's passed. */
  readonly landed?: () => Promise<ReadonlyArray<string>>
  /** Everything a check runs in besides its checkout: its image and the installed CLI. A check may read
   * any file of it, so a pass counts only in the same one. */
  readonly environment: string
  readonly installed?: InstalledFrom
  /** The host's Effect CI version, part of `environment`, to say when it changed. */
  readonly version?: string
  /** What the host gives this run's checks: `given` has the values of `secrets`, null for one it gets
   * none of, and `plain` everything else it gives them. A check's CLI reports which plain variables
   * it read (`hostVariablesName`). A pass counts for another run only when that run is given the same. */
  readonly variables?: {
    readonly given: (secrets: ReadonlyArray<string>) => Promise<Readonly<Record<string, string | null>>>
    readonly plain?: () => Promise<Readonly<Record<string, string>>>
    readonly seal: VariableSeal
  }
  /** `--force`: every check runs, whatever passed before, and its result replaces the saved one. */
  readonly forced?: boolean
  /** `effect-ci-trace` in the workspace image. Default `/usr/local/bin/effect-ci-trace`; without it a
   * check has no trace, so it counts as changed. */
  readonly tracer?: string
  /** Which commands are checks. Default: every command of an action nothing consumes, from the
   * run's own plan. A host that plans the project in a Container (its Worker never imports the
   * project's workflow) names them itself. */
  readonly check?: (stepId: string, command: string) => boolean
}

/** Supersession inside a check's Container (its WorkspaceContainer): the coordinator's
 * `BranchEvent`s, until the returned stop. Nothing polls: no head polls, no heartbeats. */
export interface SupersedeRun extends SupersedeOptions {
  /** Vite+'s results of other checks. Without it, a check that runs runs all its tasks. */
  readonly tasks?: SharedTasks
  readonly subscribe: (listener: (event: BranchEvent) => void) => Promise<() => Promise<void>>
}

/** The coordinator's events, one at a time; `next` resolves undefined once closed. */
const subscription = async (subscribe: SupersedeRun["subscribe"]) => {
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

/** `SupersedeOptions` for a run of `repository` at `ref` (`refs/heads/<branch>`) or in a merge queue
 * (`queue`), or undefined for a tag or detached run. */
export const branchSupersede = (options: {
  readonly namespace: DurableObjectNamespace
  readonly repository: string
  readonly ref: string | undefined
  /** Set only by the host that queued this run's commit. A ref never says it: whoever starts a run
   * (a push, `POST /runs`) chooses its ref. */
  readonly queue?: { readonly base: string }
  /** The run's commit: on the default branch, it may be one its merge queue landed. */
  readonly revision?: string
  /** The commits the host landed on `queue.base`, newest first. Never one that only asked to land. */
  readonly landings?: () => Promise<ReadonlyArray<string>>
  /** The commits the host landed on the default branch, newest first (`SupersedeOptions.landed`). */
  readonly landed?: SupersedeOptions["landed"]
  readonly mainRun?: SupersedeOptions["mainRun"]
  /** The branch the queued commit (or `commit`) was pushed to, and the runs the host started for that push. */
  readonly pushed?: (commit?: string) => Promise<{ readonly branch: string; readonly runs: ReadonlyArray<string> } | undefined>
  readonly alive?: SupersedeOptions["alive"]
  readonly defaultBranch: string
  /** The run's commit landed on this branch, not the default one, through the branch's own merge queue. */
  readonly fromQueue?: boolean
  /** The run's commit landed on the default branch before any check of it: that one has no merge queue. */
  readonly landedFirst?: boolean
  readonly changes: SupersedeOptions["changes"]
  readonly environment: string
  readonly installed?: InstalledFrom
  /** The host's Effect CI version, part of `environment`, to say when it changed. */
  readonly version?: string
  readonly variables?: SupersedeOptions["variables"]
  readonly forced?: boolean
  readonly tracer?: string
  readonly check?: SupersedeOptions["check"]
}): SupersedeOptions | undefined => {
  // A merge queue candidate has a coordinator of its own. What may ship something counts elsewhere only once it
  // landed: for the branch's run of that commit (landedFrom), and for later candidates (landings). The rest is shared.
  const { queue, revision, landings, pushed } = options
  if (queue && !revision) return undefined
  const branch = queue ? `${queue.base}'s merge queue`
    : options.ref?.startsWith("refs/heads/") ? options.ref.slice("refs/heads/".length) : undefined
  if (!branch) return undefined
  const isDefault = !queue && branch === options.defaultBranch
  const candidates = async (base: string, landed: () => Promise<ReadonlyArray<string>>, but?: string) => (await landed()).filter(commit => commit !== but)
    .slice(0, landingsLimit).map(commit => ({ commit, coordinator: queueCoordinator(options.namespace, options.repository, base, commit) }))
  return {
    coordinator: queue ? queueCoordinator(options.namespace, options.repository, queue.base, revision!)
      : branchCoordinator(options.namespace, options.repository, branch),
    shared: sharedAnswers(options.namespace, options.repository),
    // A queue candidate is one commit: nothing supersedes it.
    branch, protected: isDefault || !!queue,
    // Every checkout on a host is detached, with the run's own repository as its origin.
    changes: async (from, to) => {
      const changes = await options.changes(from, to), sameFiles = from === to || !changes.unknown && !changes.files.size && !changes.dirs.size
      return { ...changes, answers: { "its origin": options.repository, "its branch": "HEAD", "its top folder": "", "its commit": "", ...(sameFiles ? { "its files": "" } : {}) } }
    }, environment: options.environment,
    ...(options.installed ? { installed: options.installed } : {}),
    ...(options.version ? { version: options.version } : {}),
    ...(isDefault ? {} : { fallback: branchCoordinator(options.namespace, options.repository, options.defaultBranch) }),
    ...(options.alive ? { alive: options.alive } : {}),
    ...(isDefault && options.landed ? { landed: options.landed } : {}),
    ...(!isDefault && !queue && options.mainRun ? { mainRun: options.mainRun } : {}),
    ...((isDefault || options.fromQueue) && options.revision ? { landedFrom: queueCoordinator(options.namespace, options.repository, branch, options.revision) } : {}),
    ...(queue && landings ? { landings: () => candidates(queue.base, landings, revision) } : {}),
    ...(!isDefault && !queue && options.landed ? { mainLandings: () => candidates(options.defaultBranch, options.landed!) } : {}),
    ...(isDefault && options.landedFirst ? { landedFirst: true } : {}),
    ...(queue && pushed ? { pushed: async commit => {
      const found = await pushed(commit)
      return found && { coordinator: branchCoordinator(options.namespace, options.repository, found.branch), runs: found.runs }
    } } : {}),
    ...(options.variables ? { variables: options.variables } : {}),
    ...(options.forced ? { forced: true } : {}),
    ...(options.tracer ? { tracer: options.tracer } : {}),
    ...(options.check ? { check: options.check } : {}),
  }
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
  /** The secrets and answers the host gives its command, sealed by whoever gives them (`sealedVariables`). Read again
   * elsewhere, a secret changed meanwhile would be recorded as shipped. */
  readonly variables?: CheckVariables | undefined
  /** Runs a shell command in the check's Container. `attempt`: this check's on the branch, for `recordStoredResult`. */
  readonly execute: (command: string, attempt: string) => Promise<CheckResult>
  /** Reads a file relative to `cwd`, or undefined when it is missing. */
  readonly readFile: (path: string) => Promise<string | undefined>
  /** Reads several at once. Without it, `readFile` reads each. */
  readonly readFiles?: (paths: ReadonlyArray<string>) => Promise<ReadonlyArray<string | undefined>>
  /** The Object whose Container runs it. */
  readonly container?: string
  /** Stops everything running in the check's Container. */
  readonly interrupt: (reason: string) => Promise<void>
  /** It runs, and this is why. */
  readonly because?: (why: Because) => void
  /** The host's store of the files builds wrote. Without it, every build is made again. */
  readonly files?: KeepsFiles
}
export interface KeepsFiles {
  /** Stores `size` bytes of `path`, a file of the Container, and `record`s it. Nobody waits for it but the end of the Container. */
  readonly keep: (path: string, size: number, record: (file: Pick<KeptFiles, "key" | "hash" | "size"> | { readonly no: string }) => Promise<void>) => void
  /** Writes them to `broughtPath` in the Container. False: they are gone, or aren't what was stored. */
  readonly bring: (files: KeptFiles) => Promise<boolean>
}

/** The most bytes the host reads back to know what a check and its install read: above it the check counts for no other commit. */
export const traceLimit = 2 * 1024 * 1024
const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`
const short = Supersede.short

export { checkReadsOf, installTracePath, type CheckoutBefore, type CheckReads, type InstallTrace } from "./check-reads.ts"

/** Writes the result of a command that ended, whose Object was reset or failed before it recorded that: a later deploy
 * of an older commit must see that this one passed. Without what it read or printed, it counts for no other commit. */
export const recordStoredResult = async (coordinator: BranchCoordinatorApi, id: string, exitCode: number): Promise<void> => {
  const attempt = await coordinator.attempt(id)
  if (!attempt || attempt.state === "passed" || attempt.state === "cancelled") return
  const state = exitCode === 0 ? "passed" : "failed"
  await coordinator.update(id, { state })
  await coordinator.log(`${short(attempt.commit)} ${attempt.label}: ${state}; the host lost what it read, so it counts for no other commit`).catch(() => undefined)
}

/** How soon to ask again after no answer; twice as long each time. */
const askAgainMs = 5_000

/** Before something waits for `run`: one stopped from outside sends no event, so it is asked once whether it
 * still goes. If not, the coordinator stops what it left running and tells everyone waiting for it. While
 * nobody can tell, it counts as running and is asked again. Returns what ends the asking. */
const endIfDead = async (options: SupersedeOptions, attempt: CheckAttempt, say: (line: string) => Promise<unknown>): Promise<() => void> => {
  const { alive, coordinator } = options, { id, run } = attempt
  let timer: ReturnType<typeof setTimeout> | undefined, over = !alive
  const ask = async (again: number): Promise<void> => {
    if (over) return
    try {
      if (await alive!(run)) return
      await coordinator.ended(run)
      if ((await coordinator.attempt(id))?.state !== "running") return void await say(`run ${run} was stopped, and so is its Container: not waiting for it`)
      if (again === askAgainMs) await say(`run ${run} was stopped, but its command may still run: waiting until its Container is gone`)
    } catch (error) {
      if (again === askAgainMs) await say(`can't tell whether run ${run} still goes, so waiting for it: ${String(error).slice(0, 200)}`)
    }
    if (!over) timer = setTimeout(() => void ask(again * 2), again)
  }
  await ask(askAgainMs)
  return () => { over = true; clearTimeout(timer) }
}

/**
 * Waits for another run's attempt to finish: the coordinator sends it once it did. Its own check's
 * Container reports a lost command as failed, and a run that ended marks its attempts abandoned
 * (`ended`), so a dead run's attempt finishes too.
 */
const waitFor = async (options: SupersedeRun, attempt: CheckAttempt, say: (line: string) => Promise<unknown>): Promise<CheckAttempt> => {
  const { coordinator } = options
  const events = await subscription(options.subscribe)
  let done = () => {}
  try {
    done = await endIfDead(options, attempt, say)
    const now = await coordinator.attempt(attempt.id)
    if (!now) return { ...attempt, state: "cancelled", abandoned: "its attempt is gone" }
    if (now.state !== "running") return now
    for (;;) {
      const event = await events.next()
      if (!event) return { ...now, state: "cancelled", abandoned: "stopped listening" }
      if ("attempt" in event && event.attempt.id === attempt.id && event.attempt.state !== "running") return event.attempt
    }
  } finally { done(); await events.close() }
}

/** Waits until every attempt of the step that started before attempt `id` ended. */
const turn = async (options: SupersedeRun, check: Pick<SupersededCommand, "run" | "stepId">, id: string, say: (line: string) => Promise<unknown>): Promise<void> => {
  const first = await options.coordinator.ahead(id)
  if (first === undefined) return
  const why = `waiting for its turn, after run ${ownRun(first.run)}. ${howToGoOn}`
  await options.coordinator.waits(check.run, check.stepId, why)
  await say(why)
  const events = await subscription(options.subscribe)
  let asked: string | undefined, done = () => {}
  try {
    for (let before = await options.coordinator.ahead(id); before; before = await options.coordinator.ahead(id)) {
      if (before.id !== asked) {
        done()
        asked = before.id
        done = await endIfDead(options, before, say)
      } else if (!await events.next()) throw Error("Stopped listening for the check's turn")
    }
  } finally { done(); await events.close(); await options.coordinator.waits(check.run, check.stepId, null) }
}

/** The exit code a cancelled check reports: 128 + SIGINT, as a shell reports an interrupted command. */
export const supersededExitCode = 130

/**
 * Runs one check command with per-check supersession (see the module comment). Returns its result,
 * an earlier run's result that counts for this commit, or a cancelled result (`supersededExitCode`).
 */
const lineOf = (mark: string, command: string) => new RegExp(`^ ?${mark}(.*)$`, "m").exec(command)?.[1]
const afterSecretsKey = "after a step with a secret"
const afterSecrets = (check: Pick<SupersededCommand, "command">) => check.command.includes(CIInternal.afterSecretsMarker)
const checkKey = (options: Pick<SupersedeOptions, "environment" | "forced">, check: Pick<SupersededCommand, "stepId" | "command" | "cwd">) =>
  // "reads-14": every name as the program wrote it, left by no process of the check's own (packages/trace), kept compressed, run with CI=true, and reads with the real paths every link led to, its own too, Git data, every listed folder, the files a check wrote, what every install script read and the variables it read. An older pass never matches.
  // A forced run's command differs only in its flag, and one behind an approval in its mark: it answers for the same check.
  JSON.stringify(["reads-14", options.environment, check.stepId, (options.forced ? check.command.replace(" --force ", " ") : check.command).replace(`${CIInternal.approvalCheckMarker} `, "").replace(`${CIInternal.afterSecretsMarker} `, "").replace(new RegExp(`^ ?(${CIInternal.keptWorkMark}|${CIInternal.broughtMark}).*\n`, "gm"), ""), check.cwd,
    // What passed where no step with a secret came before it says nothing of what that one may have shipped, nor the other way round.
    ...(afterSecrets(check) ? [afterSecretsKey] : [])])
const checkStep = (check: Pick<SupersededCommand, "stepId" | "cwd">) => JSON.stringify([check.cwd, check.stepId])
const checkLabel = (check: Pick<SupersededCommand, "stepId" | "command">) => `[${check.stepId}] ${check.command.split("\n")[0]!.slice(0, 120)}`
const checkLog = (options: SupersedeOptions, check: Pick<SupersededCommand, "stepId" | "command" | "commit">) =>
  (line: string) => options.coordinator.log(`${short(check.commit)} ${checkLabel(check)}: ${line}`).catch(() => undefined)

type AskedCheck = Pick<SupersededCommand, "stepId" | "command" | "cwd" | "run" | "commit" | "variables">
/** It runs a `CI.always` step: no pass stands in for it. */
const runsAlways = (check: Pick<SupersededCommand, "command">) => check.command.includes(alwaysCheckMarker)
/** Which step makes it run every time, as its command says it for people. */
const alwaysWhy = new RegExp(` ${CIInternal.alwaysCheckWhy}'((?:[^']|'\\\\'')*)'`)
const always = ({ command }: Pick<SupersededCommand, "command">): Because => {
  const why = alwaysWhy.exec(command)?.[1]?.replaceAll("'\\''", "'")
  return { reason: "always", ...(why ? { name: why } : {}) }
}

/** A person just approved it: it runs. An older pass, from before something else shipped, never
 * stands in for that answer (`approvedResult` decides before anyone is asked). */
const justApproved = (check: Pick<SupersededCommand, "command">) => check.command.includes(CIInternal.approvedRequestPrefix)

/** What a run gives a check granted `secrets` and given `answers` (JSON, by step). Undefined when it gets none. */
export const sealedVariables = async (options: Pick<SupersedeOptions, "variables">, secrets: ReadonlyArray<string>, answers: Readonly<Record<string, string>> = {}): Promise<CheckVariables | undefined> => {
  const answered = Object.fromEntries(Object.entries(answers).map(([id, value]) => [answerName(id), value]))
  // Nothing to compare an answer with: it is never the same one.
  if (!options.variables) return Object.keys(answered).length ? Object.fromEntries(Object.keys(answered).map(name => [name, { secret: false, seen: null }])) : undefined
  if (!secrets.length && !Object.keys(answered).length) return undefined
  const sealed = await options.variables.seal.seal({ ...secrets.length ? await options.variables.given(secrets) : {}, ...answered })
  return Object.fromEntries(Object.entries(sealed).map(([name, seen]) => [name, { secret: !Object.hasOwn(answered, name), seen }]))
}
/** The plain variables `names`, as a run's commands are `given` them. */
const plainOf = async (options: SupersedeOptions, names: ReadonlyArray<string>, given: Readonly<Record<string, string>>): Promise<CheckVariables> => {
  if (!options.variables || names.length === 0) return {}
  const sealed = await options.variables.seal.seal(Object.fromEntries(names.map(name => [name, Object.hasOwn(given, name) ? given[name]! : null])))
  return Object.fromEntries(names.map(name => [name, { secret: false, seen: sealed[name] ?? null }]))
}
/** The plain variables a check's CLI wrote that it read; undefined when it wrote nothing usable. */
const reportedNames = (text: string | undefined): ReadonlyArray<string> | undefined => {
  try {
    const names = JSON.parse(text ?? "") as unknown
    return Array.isArray(names) && names.length <= 200 && names.every(name => typeof name === "string" && /^[A-Za-z_][A-Za-z0-9_]{0,199}$/.test(name))
      ? names as ReadonlyArray<string> : undefined
  } catch { return undefined }
}
/** The first variable `check`'s run is given another value of than `attempt` was. */
const changedVariable = async (options: SupersedeOptions, attempt: CheckAttempt, check: AskedCheck): Promise<string | undefined> => {
  if (options.variables?.plain && !attempt.reported) return "a variable it didn't report"
  const saw = attempt.variables ?? {}
  const plain = Object.keys(saw).filter(name => !saw[name]!.secret)
  const now = { ...plain.length ? await plainOf(options, plain, await options.variables?.plain?.() ?? {}) : {}, ...check.variables }
  // The commit's name, as when it asks Git for it (`changesFor`).
  const sameButName = (name: string) => Supersede.commitVariables.includes(name) && !mayShip(check) && !!now[name] && !!saw[name] && !now[name]!.secret && !saw[name]!.secret && !!attempt.reads && unpackReads(attempt.reads)?.answers?.[Supersede.nothingMore] === ""
  const answers = new Set([...answersIn(now), ...answersIn(saw)])
  return [...new Set([...Object.keys(now), ...Object.keys(saw)])].find(name => (now[name]?.seen !== saw[name]?.seen || answers.has(name) && !now[name]?.seen) && !sameButName(name))
}

/** It is given a secret or an answer from outside, or a person approves it, or what it waits for. */
const mayShip = (check: AskedCheck): boolean => Object.keys(check.variables ?? {}).length > 0 || check.command.includes(CIInternal.approvalCheckMarker) || justApproved(check)

/** Its answer belongs to the content it read, whenever and on whichever commit it ran. Not so for a check that may ship, or that comes after
 * one: what is live is no content of its commit, so for those every commit that ran since counts (`changedSince`), and going back runs
 * them again. On the default branch that may be any step its merge queue didn't check first, also one that is given no secret. Where it has no
 * queue, a branch did check it first when this very command passed on one, on any content. */
const byContent = async (options: Pick<SupersedeOptions, "landedFrom" | "landedFirst" | "shared" | "environment" | "forced">, check: AskedCheck): Promise<boolean> =>
  !mayShip(check) && !afterSecrets(check) && (!options.landedFrom || await options.landedFrom.ran(checkStep(check))
    || !!options.landedFirst && !!(await options.shared?.answers(checkKey(options, check), check.run))?.some(({ state }) => state === "passed"))

/** What changed between two commits, for `check`. Another commit gives a check that asked for the commit's name the same
 * result, but for that name, while no file it read changed. One that is given a secret, or that a person approves (it, or
 * what it waits for), may ship under that name: for it, another commit is another answer. */
const changesFor = async (options: SupersedeOptions, check: AskedCheck, from: string, to: string): Promise<Supersede.CommitChanges> => {
  const changes = await options.changes(from, to)
  if (from === to || !mayShip(check)) return changes
  const { "its commit": _, ...answers } = changes.answers ?? {}
  return { ...changes, answers }
}

/** The last of `answers` (newest first) that `check` gave on the very content of its commit, and given the same variables. A failure
 * counts too, so an older pass doesn't: it had the same content, and another answer. `counts`: whether a pass may be taken here at all. */
const foundBefore = async (options: SupersedeOptions, check: AskedCheck, answers: ReadonlyArray<CheckAttempt>, counts: (attempt: CheckAttempt) => boolean | Promise<boolean> = () => true): Promise<CheckAttempt | undefined> => {
  // A check that failed left no list of what it read, as it may have stopped early. What an older pass read says it: the same content there failed since.
  const failures: Array<CheckAttempt> = [], sameFor = async (reads: CheckAttempt["reads"], { commit }: CheckAttempt) =>
    changedRead(reads, await changesFor(options, check, commit, check.commit)) === undefined
  for (const attempt of answers) {
    const failed = attempt.state !== "passed"
    if (failed && !attempt.reads) { failures.push(attempt); continue }
    if (!await sameFor(attempt.reads, attempt)) continue
    for (const failure of failures) if (await sameFor(attempt.reads, failure)) return failure
    // Only a pass says which variables it read.
    if (failed || attempt.result && await changedVariable(options, attempt, check) === undefined && await counts(attempt)) return attempt
  }
  // Nothing older to go by: it failed on these very files.
  for (const failure of failures) {
    const { unknown, files, dirs } = await options.changes(failure.commit, check.commit)
    if (!unknown && !files.size && !dirs.size) return failure
  }
  return undefined
}

/** What any run on this host last found on the very content of `check`'s commit, whichever branch it ran for. Whoever can push may have
 * forged that pass: accepted (SELF-HOST.md). The newest answer is compared alone: agents at work on the same files mostly find it there. */
const foundAnywhere = async (options: SupersedeOptions, check: AskedCheck): Promise<CheckAttempt | undefined> => {
  if (!options.shared || !await byContent(options, check)) return undefined
  const answers = await options.shared.answers(checkKey(options, check), check.run)
  if (answers[0]?.state === "passed" && await foundBefore(options, check, answers.slice(0, 1))) return answers[0]
  await Promise.all(answers.map(({ commit }) => options.changes(commit, check.commit)))
  return foundBefore(options, check, answers)
}

/** What is known of `check` before it runs: `lastAttempt`, and what a run for another branch found on this content since. `taken`: that one passed.
 * One that failed is the last answer, so it is `earlier`: no older pass counts. */
const known = async (options: SupersedeOptions, check: AskedCheck): Promise<Awaited<ReturnType<typeof lastAttempt>> & { readonly taken?: CheckAttempt }> => {
  const [own, found] = await Promise.all([lastAttempt(options, check), foundAnywhere(options, check)]), here = own.other ? undefined : own.earlier
  if (!found) return own
  if (found.state === "passed") return here?.state === "passed" ? own : { ...own, taken: found }
  return here?.state === "running" ? own : { earlier: found }
}
const takeShared = (options: SupersedeOptions, check: AskedCheck, { taken }: { readonly taken?: CheckAttempt }) =>
  taken?.result && adopt(options, check, taken, taken.result, ({ why }) => `passed on ${short(taken.commit)}, on whichever branch, counts for ${short(check.commit)}: ${why}, reused`)

/** The attempt on this branch that says most about `check`: its last answer on this content, or one that still runs and by what it read last
 * has the same. `other`: there is none, and this is only its last attempt, on other content. */
const lastAttempt = async (options: SupersedeOptions, check: AskedCheck): Promise<{ readonly earlier?: CheckAttempt; readonly other?: true }> => {
  const key = checkKey(options, check), latest = await options.coordinator.latest(key, check.run)
  if (!latest || !await byContent(options, check)) return latest ? { earlier: latest } : {}
  if (latest.state === "running" && changedRead(latest.prediction, await changesFor(options, check, latest.commit, check.commit)) === undefined) return { earlier: latest }
  const found = latest.state === "passed" && await foundBefore(options, check, [latest]) || await foundBefore(options, check, await options.coordinator.answers(key, check.run))
  return found ? { earlier: found } : { earlier: latest, other: true }
}

/**
 * What `check`'s commit, or any commit the branch ran since `attempt`, changed of what it read, or a
 * variable its run is given another value of. Every commit since counts: after a commit and its revert, nothing differs from the older pass, but the commit between may
 * have shipped something else.
 */
const changedSince = async (options: SupersedeOptions, attempt: CheckAttempt, check: AskedCheck, asking?: string): Promise<{ readonly input: string; readonly by: string; readonly variable?: true; readonly changes?: Supersede.CommitChanges } | { readonly through: number | undefined }> => {
  const since = await byContent(options, check) ? { commits: [], through: attempt.through } : await options.coordinator.since(attempt.id, asking)
  for (const by of new Set([check.commit, ...since?.commits ?? []])) {
    const changes = await changesFor(options, check, attempt.commit, by), input = changedRead(attempt.reads, changes)
    if (input !== undefined) return { input, by, changes }
  }
  if (!since) return { input: "what ran since", by: check.commit }
  const variable = await changedVariable(options, attempt, check)
  return variable === undefined ? { through: since.through } : { input: variable, by: check.commit, variable: true }
}

/** What stands in the way of a pass when no file or variable does: `changedSince`'s own words, by the name people see. */
const notReusable: Readonly<Record<string, string>> = { "its result": "no result", "what ran since": "other runs since", "a variable it didn't report": "unreported variables",
  "no trace yet": "untraced: counts for its own commit only", "a record that can't be read": "no trace", "an unreadable diff": "no diff" }
/** The files that changed `input`: a folder a check listed changed by what came or went in it, one it read whole by any file below it.
 * More than three say no more than the folder. */
const filesOf = (input: string, changes: Supersede.CommitChanges | undefined): Pick<Because, "files" | "is"> => {
  const folder = input.replace(/\*\*$/, ""), above = folder === "/" ? "" : folder, all = [...changes?.files ?? []].filter(file => !changes?.folders?.has(file))
  const found = !folder.endsWith("/") ? all.filter(file => file === input)
    : all.filter(file => file.startsWith(above) && (input.endsWith("**") || changes?.came?.has(above + file.slice(above.length).split("/")[0])))
  const files = found.length && found.length <= 3 ? found.sort() : [folder], is = files.length === 1 ? changes?.came?.get(files[0]!) : undefined
  return { files, ...(is ? { is } : {}) }
}
/** What `changedSince` or `changedRead` found, as a reason. */
const becauseOf = ({ input, variable, changes }: { readonly input: string; readonly variable?: true; readonly changes?: Supersede.CommitChanges }): Because =>
  input in notReusable ? { reason: "not-reusable", name: notReusable[input]! }
    : variable ? { reason: "setting-changed", name: input.replace(answerName(""), "") }
    // Turborepo reads Git's index, which lists every file: which one of them changed may be nothing to the check.
    : input === ".git/index" || input === ".git, asked for its files" ? { reason: "setting-changed", name: "Git's file list" }
    : { reason: "inputs-changed", ...input.startsWith(".git, asked for ") ? { files: [".git/"] } : filesOf(input, changes) }
const becauseText = ({ reason, files, is, name, from, to }: Because): string =>
  reason === "inputs-changed" ? `${files!.join(", ")} ${is ? `is ${is}` : "changed"}` : reason === "setting-changed" ? from ? `${name} ${from} → ${to}` : `${name} changed`
    : reason === "not-reusable" ? `its earlier pass can't count (${name})` : reason === "failed-before" ? "it didn't pass before" : reason === "superseded" ? `its run on ${name} was superseded`
    : reason === "first-run" ? "its first run" : reason === "asks-approval" ? "it asks for approval each time" : reason === "forced" ? "asked to run everything" : `it always runs${name ? `: ${name}` : ""}`

/** A step with an approval starts each time, to ask it: whether it needs a new answer is decided then (`approvedResult`). */
const asksFirst: Because = { reason: "asks-approval" }
/** An attempt that ended without a pass. One that a newer commit stopped, or that stopped to ask for an approval, didn't fail. */
const notPassed = ({ result, cancelled, commit }: CheckAttempt): Because => cancelled ? { reason: "superseded", name: short(commit) } : result?.stderr.split("\n").some(line => line.startsWith(CIInternal.approvalRequestMarker)) ? asksFirst : { reason: "failed-before" }
/** What a newer commit changed, for people. */
const changedText = (input: string): string =>
  input === "no trace yet" || input === "a record that can't be read" ? "nothing earlier to compare with on this version"
    : input === "an unreadable diff" ? "what it changed couldn't be read" : `'${input}' changed`

/** What differs from the check's last run, when it had another key: for people, never a decision. */
const whyAnew = async (options: SupersedeOptions, check: AskedCheck): Promise<Because | undefined> => {
  const step = checkStep(check), found = [await options.coordinator.previous(step, check.run)]
  if (found[0] === undefined) {
    // Where a pass to reuse is looked for: its branch's run of the same files, then what landed, newest first. The queue keeps
    // what it ran with each commit, so the default branch's own record of the check can be much older.
    const [pushed, landed, main] = await Promise.all([options.pushed?.().then(from => from?.coordinator.previous(step, check.run)),
      (options.landings ?? options.mainLandings)?.().then(all => Promise.all(all.map(({ coordinator }) => coordinator.previous(step, check.run)))), options.fallback?.previous(step, check.run)])
    const changes = pushed && await options.changes(pushed.commit, check.commit), same = changes && !changes.unknown && !changes.files.size && !changes.dirs.size
    found.push(...same ? [pushed] : [], ...landed ?? [], main, pushed)
  }
  const before = found.find(attempt => attempt !== undefined)
  if (before === undefined) return { reason: "first-run" }
  // It ran, and its record is gone: an older one would give a reason that isn't true.
  if (!before) return undefined
  const was = before.installed, now = options.installed
  const updated: Because | undefined = before.version && options.version && before.version !== options.version
    ? { reason: "setting-changed", name: "effect-ci", from: before.version, to: options.version } : undefined
  // Only one of the two has it: the host couldn't read it in time, or didn't keep it yet. Not known.
  if (!was !== !now) return updated
  if (was && now && was.key !== now.key) {
    const files = Object.keys({ ...now.made, ...was.made }).filter(path => was.made[path] !== now.made[path]).slice(0, 3)
    return files.length ? { reason: "inputs-changed", files } : updated ?? { reason: "setting-changed", name: "dependency inputs" }
  }
  const [, environment, , command, , after] = JSON.parse(before.key) as ReadonlyArray<string>
  if (environment !== options.environment) return updated
  if (command !== (JSON.parse(checkKey(options, check)) as ReadonlyArray<string>)[3])
    return answersIn(check.variables).length && !answersIn(before.variables).length ? { reason: "not-reusable", name: "no answer to compare" } : { reason: "setting-changed", name: "command" }
  if ((after !== undefined) !== afterSecrets(check)) return { reason: "not-reusable", name: after === undefined ? "nothing with a secret ran before it" : "a step with a secret ran before it" }
  if (before.state === "running") return undefined
  if (before.state !== "passed") return notPassed(before)
  const changes = await changesFor(options, check, before.commit, check.commit), input = changedRead(before.reads, changes)
  if (input !== undefined) return becauseOf({ input, changes })
  const variable = await changedVariable(options, before, check)
  if (variable !== undefined) return becauseOf({ input: variable, variable: true })
  // Nothing differs. What is given a secret may ship, so its pass on another branch, or before the queue, counts for no other run.
  return before.state === "passed" && Object.values(check.variables ?? {}).some(({ secret }) => secret) ? { reason: "not-reusable", name: "it is given a secret" } : undefined
}

/** Where a reused pass comes from, and why it counts: for people, never a decision. */
export interface ReusedFrom {
  /** The commit it ran on. */
  readonly commit: string
  readonly why: "same commit" | "only the commit id changed" | "inputs unchanged"
  /** The run it ran in. Absent when that attempt took its pass over from another run. */
  readonly run?: string
  /** What that pass said of the files it wrote (`placeholderNotes`): still true. */
  readonly notes?: ReadonlyArray<string>
}
/** A result with where it comes from. */
export type ReusedCheck = CheckResult & { readonly reused: ReusedFrom }
const reusedFrom = async (options: SupersedeOptions, { from: first, commit, result, run, reused }: CheckAttempt, to: string): Promise<ReusedFrom> => {
  const from = first ?? commit, { unknown, files, dirs } = await options.changes(from, to)
  const notes = CIInternal.placeholderNotes(`${result?.stdout ?? ""}\n${result?.stderr ?? ""}`)
  return { commit: from, why: from === to ? "same commit" : !unknown && !files.size && !dirs.size ? "only the commit id changed" : "inputs unchanged", ...(first || reused ? {} : { run: ownRun(run) }), ...(notes.length ? { notes } : {}) }
}

/** Records another coordinator's pass as this run's own, of this commit: nothing the check read differs. */
const adopt = async (options: SupersedeOptions, check: AskedCheck, proven: CheckAttempt, result: CheckResult, why: string | ((from: ReusedFrom) => string), reused = false): Promise<ReusedCheck> => {
  const id = `${check.run}\n${proven.key}`
  // Why that one ran is no reason of this run's.
  const { because: _because, ...pass } = proven, from = await reusedFrom(options, proven, check.commit)
  await options.coordinator.start({ ...pass, ...(from.commit === check.commit ? {} : { from: from.commit }), ...(reused ? { reused } : {}), id, run: check.run, commit: check.commit, state: "running", countsFor: [] })
  await Promise.all([options.coordinator.update(id, { state: "passed", result, ...(proven.reads ? { reads: proven.reads } : {}) }), checkLog(options, check)(typeof why === "string" ? why : why(from))])
  return { ...result, reused: from }
}

/** The merge queue passed this exact commit and landed it: that pass is this run's, recorded on
 * this branch as its own. Undefined unless `landedFrom` (main's run of a landed commit) holds one that ran
 * there: for one the queue reused, main's own records say whether anything else ran since. */
const landedResult = async (options: SupersedeOptions, check: AskedCheck): Promise<ReusedCheck | undefined> => {
  // An answer counts only where its branch's own runs were given it.
  if (!options.landedFrom || answersIn(check.variables).length) return undefined
  const proven = await options.landedFrom.latest(checkKey(options, check), check.run)
  if (proven?.state !== "passed" || proven.reused || !proven.result || proven.commit !== check.commit || await changedVariable(options, proven, check) !== undefined) return undefined
  return adopt(options, check, proven, proven.result, `passed in ${options.branch}'s merge queue on ${short(check.commit)}, which landed it: reused`)
}

/** A merge queue run's first look at a check: the push of its own commit, or of the one it squashes, already ran it, with the same command and image,
 * and given the same variables. What a step does only for some events it reports as a variable, so such a check runs again.
 * So did an earlier commit of that branch, when nothing the check read changed since. Someone who can push may have forged that pass: accepted (SELF-HOST.md).
 * Never a check that is granted a secret, or one a person approves in the queue (it, or what it waits for). */
const pushedResult = async (options: SupersedeOptions, check: AskedCheck): Promise<ReusedCheck | undefined> => {
  if (!options.pushed || check.command.includes(CIInternal.approvalCheckMarker) || Object.keys(check.variables ?? {}).length) return undefined
  const pushed = await options.pushed()
  if (!pushed) return undefined
  // An older push's run may come to this check after the last push's passed it, and is stopped then.
  const answers = await pushed.coordinator.answers(checkKey(options, check), check.run)
  const proven = await foundBefore(options, check, await byContent(options, check) ? answers : answers.slice(0, 1), async ({ run, commit, reads, reused, variables }) => {
    if (!reads || reused || Object.values(variables ?? {}).some(({ secret }) => secret) || (await options.changes(commit, check.commit)).unknown) return false
    // The host's own run of that commit, on this branch: whoever starts one by hand chooses its ref.
    const from = commit === check.commit ? pushed : await options.pushed!(commit)
    return !!from?.runs.includes(ownRun(run))
  })
  if (proven?.state !== "passed" || !proven.result) return undefined
  return adopt(options, check, proven, proven.result, `passed on ${short(proven.commit)} in its branch's run, and nothing it read changed since: reused`)
}

type Landings = Awaited<ReturnType<NonNullable<SupersedeOptions["landings"]>>>
/** The last answer on this content among the candidates that landed, newest first. The newest is asked alone: mostly it has it.
 * `failed`: where it failed elsewhere, which may be since. */
const foundLanded = async (options: SupersedeOptions, check: AskedCheck, landings: Landings, ranThere = false, failed: ReadonlyArray<CheckAttempt> = []): Promise<CheckAttempt | undefined> => {
  const answers = async (some: Landings) => (await Promise.all(some.map(({ coordinator }) => coordinator.latest(checkKey(options, check), check.run))))
    .filter(attempt => attempt !== undefined && (attempt.state === "passed" || attempt.state === "failed") && !attempt.abandoned && !(ranThere && attempt.reused)) as ReadonlyArray<CheckAttempt>
  return await foundBefore(options, check, [...failed, ...await answers(landings.slice(0, 1))]) ?? await foundBefore(options, check, [...failed, ...await answers(landings.slice(1))])
}
const takeLanded = (options: SupersedeOptions, check: AskedCheck, proven: CheckAttempt | undefined) => proven?.state === "passed" && proven.result
  ? adopt(options, check, proven, proven.result, ({ why }) => `passed on ${short(proven.commit)}, which landed, counts for ${short(check.commit)}: ${why}, reused`, true) : undefined

/** Then the last candidate that landed with an attempt at it. `ranThere`: with one that ran there, not a pass it took over from an earlier one.
 * Its pass counts when neither this commit nor any that landed since changed what it read, as on a branch
 * (`changedSince`). */
const queuedResult = async (options: SupersedeOptions, check: AskedCheck, ranThere = false): Promise<ReusedCheck | undefined> => {
  const since = [check.commit]
  if (answersIn(check.variables).length) return undefined
  if (await byContent(options, check)) return takeLanded(options, check, await foundLanded(options, check, await options.landings?.() ?? []))
  for (const { commit, coordinator } of await options.landings?.() ?? []) {
    const proven = await coordinator.latest(checkKey(options, check), check.run)
    if (ranThere && proven?.reused) { since.push(commit); continue }
    if (!proven) {
      // The step ran there in another image or with another command.
      if (await coordinator.ran(checkStep(check))) return undefined
      since.push(commit)
      continue
    }
    if (proven.state !== "passed" || !proven.result) return undefined
    if (await changedVariable(options, proven, check) !== undefined) return undefined
    for (const by of since) if (changedRead(proven.reads, await changesFor(options, check, proven.commit, by)) !== undefined) return undefined
    return adopt(options, check, proven, proven.result, ({ why }) => `passed on ${short(proven.commit)}, which landed, counts for ${short(check.commit)}: ${why}, reused`, true)
  }
  return undefined
}

/** What landed after the default branch's own last run of `check`, newest first: all of it when it never ran it. A result it
 * has for the same commit is the newer one. Nothing where the order isn't certain: its last one is gone, isn't its own push run's, or ran while another did. */
const landedSince = async (options: SupersedeOptions, check: AskedCheck): ReturnType<NonNullable<SupersedeOptions["landings"]>> => {
  // Its own first: what lands meanwhile is in the list then.
  const own = await options.fallback!.previous(checkStep(check), check.run)
  if (own === null || own?.overlapped || own && !await options.mainRun!(ownRun(own.run), own.commit)) return []
  const landings = await options.mainLandings?.() ?? [], at = own ? landings.findIndex(({ commit }) => commit === own.commit) : -1
  // Not among them: it landed before them all.
  return at < 0 ? landings : landings.slice(0, at)
}

/** A branch's first look at a check it never ran: the default branch's last attempt at it. Its pass counts when
 * it is a push run's of a landed commit, this commit changed nothing it read and this run is given the same variables. The default branch's records
 * are only read. Never a check that is granted a secret: it can ship something, here to somewhere else.
 * The newest result on the default branch's line decides, whoever recorded it: the queue keeps its own with each commit it landed,
 * so one that landed after the default branch last ran the check itself comes first (`landedSince`). A pass the queue only took over
 * is as old as the run it came from: it says nothing about a failure on the default branch since. */
const mainResult = async (options: SupersedeOptions, check: AskedCheck): Promise<ReusedCheck | undefined> => {
  if (!options.mainRun || !options.fallback || Object.keys(check.variables ?? {}).length) return undefined
  if (await byContent(options, check)) {
    const newer = await landedSince(options, check), older = (await options.mainLandings?.() ?? []).filter(({ commit }) => !newer.some(landing => landing.commit === commit))
    const pushRun = ({ run, commit, variables }: CheckAttempt) => !Object.values(variables ?? {}).some(({ secret }) => secret) && options.mainRun!(ownRun(run), commit)
    const [here, main] = await Promise.all([options.coordinator, options.fallback].map(from => from.answers(checkKey(options, check), check.run)))
    const failed = (answers: ReadonlyArray<CheckAttempt>) => answers.filter(({ state }) => state !== "passed")
    return takeLanded(options, check, newer.length ? await foundLanded(options, check, newer, await options.fallback.ran(checkStep(check)), failed(here!)) : undefined
      ) ?? takeLanded(options, check, await foundBefore(options, check, [...failed(here!), ...main!], pushRun) ?? await foundLanded(options, check, older, false, [...failed(here!), ...failed(main!)]))
  }
  const landings = await landedSince(options, check), own = landings.length > 0 && await options.fallback.ran(checkStep(check))
  for (const { coordinator } of landings) if (await coordinator.ran(checkStep(check)) && !(own && (await coordinator.latest(checkKey(options, check), check.run))?.reused))
    return queuedResult({ ...options, landings: async () => landings }, check, own)
  const proven = await options.fallback.latest(checkKey(options, check), check.run)
  if (proven?.state !== "passed" || !proven.result || Object.values(proven.variables ?? {}).some(({ secret }) => secret)) return undefined
  if (!await options.mainRun(ownRun(proven.run), proven.commit) || await changedVariable(options, proven, check) !== undefined) return undefined
  if (changedRead(proven.reads, await changesFor(options, check, proven.commit, check.commit)) !== undefined) return undefined
  return adopt(options, check, proven, proven.result, ({ why }) => `passed on ${short(proven.commit)}, which landed, counts for ${short(check.commit)}: ${why}, reused`, true)
}

/**
 * The result of an earlier run's passed attempt of this check whose reads this commit didn't
 * change, recorded as counting for this commit; undefined otherwise. What `runSuperseded` reuses
 * first, so a host can ask before it prepares a Container for the check at all.
 * `already`: called when the pass is this commit's own, or its branch's: from its branch, or the queue that landed it.
 * `runs`: called with another run's attempt that still goes and, by what it read last, reads nothing this commit changed.
 */
export const reusedResult = async (options: SupersedeOptions, check: AskedCheck, already?: () => void, runs?: (attempt: CheckAttempt) => void): Promise<ReusedCheck | undefined> => {
  if (runsAlways(check) || options.forced) return undefined
  const landed = await landedResult(options, check)
  if (landed) { already?.(); return landed }
  const last = await known(options, check), { earlier, other } = last, elsewhere = !earlier || other
  const shared = await takeShared(options, check, last)
  if (shared) return shared
  const pushed = elsewhere ? await pushedResult(options, check) : undefined
  if (pushed) { already?.(); return pushed }
  const landings = elsewhere ? await queuedResult(options, check) ?? await mainResult(options, check) : undefined
  if (landings || !earlier) return landings
  if (runs && earlier.state === "running" && ownRun(earlier.run) !== ownRun(check.run) && changedRead(earlier.prediction, await changesFor(options, check, earlier.commit, check.commit)) === undefined) runs(earlier)
  if (earlier.state !== "passed" || !earlier.result) return undefined
  const since = await changedSince(options, earlier, check)
  if ("input" in since) return undefined
  const from = await reusedFrom(options, earlier, check.commit)
  await Promise.all([options.coordinator.update(earlier.id, { countFor: check.commit, ...(since.through === undefined ? {} : { through: since.through }) }), checkLog(options, check)(`passed on ${short(earlier.commit)}, counts for ${short(check.commit)}: ${from.why}, reused`)])
  return { ...earlier.result, reused: from }
}

/** Waits until another run's `attempt` ended (`reusedResult`'s `runs`), as `runSuperseded` does, before the check has a Container:
 * `event` waits for the coordinator to send the run that event. What the check may reuse is asked again after it. */
export const attemptEnds = async (options: SupersedeOptions, check: AskedCheck, attempt: CheckAttempt, event: { readonly type: string; readonly wait: () => Promise<unknown> }): Promise<void> => {
  const { coordinator } = options, say = checkLog(options, check)
  // This run's own check started already, before a restart of the run: it goes on.
  if (await coordinator.attempt(`${check.run}\n${attempt.key}`)) return
  const why = `waiting for the result of run ${ownRun(attempt.run)}. ${howToGoOn}`;
  (await endIfDead(options, attempt, say))()
  if (!await coordinator.tell(attempt.id, { run: check.run, stepId: check.stepId, why, event: event.type })) return
  await say(`running on ${short(attempt.commit)}, inputs unchanged: ${why}`)
  await event.wait().finally(() => coordinator.waits(check.run, check.stepId, null))
}

/**
 * A check on the default branch stopped to ask for an approval. `check.command` is its command once
 * approved, which names the exact request (every field, by hash); `asked` is the one that stopped.
 * The last run of the step asked this same request, was approved and passed, in the same image and
 * given the same variables and secrets, and no commit since changed anything it read: that pass is this run's, and
 * nobody is asked. Undefined, so ask, for anything else.
 * `sameFiles`: other checks wait for this one, so what was approved is also what they do, and its own reads
 * don't tell whether that changed. Then only a commit with the same files isn't asked again, and only if none with others ran since.
 * `later`: those checks. Each one given secrets must have been given the same ones the last time it started: a
 * deploy with another token or account is something new. Undefined when they aren't all known: ask.
 * `ahead`: the step didn't start, as this commit's plan already says what it would ask. The run gets the same two records as one
 * that asked, the question and then its yes, so the next run finds them together.
 */
export const approvedResult = async (options: SupersedeOptions, check: AskedCheck & { readonly asked: string; readonly ahead?: boolean; readonly sameFiles?: boolean; readonly later?: ReadonlyArray<AskedCheck> | undefined }): Promise<CheckResult | undefined> => {
  // An equal answer is no yes.
  if (!options.landed || options.forced || runsAlways(check) || [check, ...check.later ?? []].some(({ variables }) => answersIn(variables).length)) return undefined
  const [last, proven] = await Promise.all([options.coordinator.latest(checkKey(options, { ...check, command: check.asked }), check.run),
    options.coordinator.latest(checkKey(options, check), check.run)])
  if (!last || last.run !== proven?.run || proven.state !== "passed" || !proven.result) return undefined
  const landed = await options.landed()
  if (!landed.includes(check.commit) || !landed.includes(proven.commit)) return undefined
  if (check.sameFiles) for (const by of new Set([check.commit, ...(await options.coordinator.since(proven.id, check.run))?.commits ?? [check.commit]])) {
    const { unknown, files, dirs } = await options.changes(proven.commit, by)
    if (unknown || files.size || dirs.size) return undefined
  }
  if (check.sameFiles) {
    if (!check.later) return undefined
    for (const each of check.later) {
      const now = each.variables ?? {}, before = Object.keys(now).length ? (await options.coordinator.latest(checkKey(options, each), check.run))?.variables ?? {} : {}
      if (Object.keys(now).some(name => !before[name]?.secret || before[name]!.seen !== now[name]!.seen)) return undefined
    }
  }
  if ("input" in await changedSince(options, proven, check, check.run)) return undefined
  if (check.ahead) {
    const { because: _because, state, result, reads, ...question } = last, id = `${check.run}\n${last.key}`
    await options.coordinator.start({ ...question, id, run: check.run, commit: check.commit, state: "running", countsFor: [] })
    await options.coordinator.update(id, { state, ...(result ? { result } : {}), ...(reads ? { reads } : {}) })
  }
  return adopt(options, check, proven, proven.result, `approved and passed on ${short(proven.commit)}, counts for ${short(check.commit)}: same request, inputs unchanged, reused`)
}

/** The build a check starts with, when one passed with the very same inputs: as for a check, but its files ship, so another commit id
 * is another input. What it wrote is compared by the commit it really ran on, whichever run took that pass over since. */
const keptBuild = async (options: SupersedeOptions, check: SupersededCommand): Promise<{ readonly id: string } & ({ readonly no: string } | { readonly build: CheckAttempt & { readonly files: KeptFiles }; readonly said: string }) | undefined> => {
  const line = lineOf(CIInternal.broughtMark, check.command)
  if (!line || !check.files) return undefined
  const { id, stepId, command } = JSON.parse(line) as { readonly id: string; readonly stepId: string; readonly command: string }
  // A build is the same one wherever it ran.
  const keys = [command, `${CIInternal.afterSecretsMarker} ${command}`].map(command => checkKey(options, { ...check, stepId, command })), plain = await options.variables?.plain?.()
  let no: string | undefined
  // The newest first: why that one can't be used is what people hear.
  for (const from of [options.landedFrom, options.coordinator]) for (const key of keys) for (const attempt of await from?.answers(key, check.run) ?? []) {
    const { files, commit } = attempt, ran = attempt.from ?? commit
    if (attempt.state !== "passed" || !files || !plain) continue
    if ("no" in files) { no ??= files.no; continue }
    const changed = async (): Promise<string | undefined> => {
      if (files.work !== lineOf(CIInternal.keptWorkMark, command)) return "its commands changed"
      const input = changedRead(attempt.reads, await options.changes(ran, check.commit))
      if (input !== undefined) return input === ".git/commit" || input.endsWith("its commit") ? "the commit id changed" : becauseText(becauseOf({ input }))
      const names = Object.keys(files.variables), now = await plainOf(options, names, plain), given = await options.variables!.given(names)
      const other = names.find(name => given[name] !== null || now[name]!.seen !== files.variables[name]!.seen)
      if (other !== undefined) return Supersede.commitVariables.includes(other) ? "the commit id changed" : `${other} changed`
      if (!await check.files!.bring(files)) return `the build from ${short(ran)} is no longer kept`
    }
    const why = await changed()
    if (why === undefined) return { id, build: { ...attempt, files }, said: `reused from ${short(ran)}, built ${ago(Date.now() - files.at)}: ${ran === check.commit ? "same commit" : "inputs unchanged"}` }
    no ??= why
  }
  return { id, no: no ?? "no earlier build of it to use" }
}
const ago = (ms: number): string => {
  const minutes = Math.floor(ms / 60_000), [count, unit] = minutes < 60 ? [minutes, "minute"] : [Math.floor(minutes / 60), "hour"]
  return count === 0 ? "just now" : `${count} ${unit}${count === 1 ? "" : "s"} ago`
}

/** For one check's first look: why it runs again (`whyAnew`) reads the same lists that were just looked through for a pass. */
const lookedUpOnce = <O extends SupersedeOptions>(options: O): O => {
  const once = <A>(look: () => Promise<A>) => { let found: Promise<A> | undefined; return () => found ??= look() }
  const { landings, mainLandings, pushed } = options, own = pushed && once(() => pushed())
  return { ...options, ...(landings ? { landings: once(landings) } : {}), ...(mainLandings ? { mainLandings: once(mainLandings) } : {}),
    ...(pushed ? { pushed: (commit?: string) => commit === undefined ? own!() : pushed(commit) } : {}) }
}

export const runSuperseded = async (options: SupersedeRun, check: SupersededCommand): Promise<CheckResult> => {
  const { coordinator } = options
  const key = checkKey(options, check)
  const label = checkLabel(check)
  const say = checkLog(options, check)

  // The merge queue passed this exact commit and landed it: that pass is this run's.
  // (Only awaited when there is one: an extra await here reorders BranchState's log writes.)
  const fresh = runsAlways(check) || justApproved(check) || options.forced || check.command.includes(CIInternal.planCheckMarker)
  const landed = options.landedFrom && !fresh ? await landedResult(options, check) : undefined
  if (landed) return landed

  // An earlier run's attempt that counts for this commit.
  const latest = fresh ? await coordinator.latest(key, check.run) : undefined
  if (latest?.state === "running") (await endIfDead(options, latest, say))()
  const last = fresh ? {} as Awaited<ReturnType<typeof known>> : await known(options, check), { earlier, other } = last
  const shared = await takeShared(options, check, last)
  if (shared) return shared
  const first = lookedUpOnce(options), elsewhere = !fresh && (!earlier || other)
  const pushed = options.pushed && elsewhere ? await pushedResult(first, check) : undefined
  if (pushed) return pushed
  const queued = options.landings && elsewhere ? await queuedResult(first, check) : undefined
  if (queued) return queued
  const main = options.mainRun && elsewhere ? await mainResult(first, check) : undefined
  if (main) return main
  let because: Because | undefined = options.forced ? { reason: "forced" } : runsAlways(check) ? always(check) : justApproved(check) ? asksFirst
    : fresh || earlier ? undefined : await whyAnew(first, check).catch(() => undefined)
  // What this run writes on its branch before its command goes together: `coordinator` gets it in order, and all of it is there before that starts.
  const wrote: Array<Promise<unknown>> = []
  if (because && !fresh && because.reason !== "first-run") wrote.push(say(`${becauseText(because)}: running on ${short(check.commit)}`))
  if (earlier && (earlier.state === "passed" || earlier.state === "running")) {
    const changes = await changesFor(options, check, earlier.commit, check.commit)
    if (earlier.state === "passed") {
      const since = earlier.result ? await changedSince(options, earlier, check) : { input: "its result", by: check.commit }
      if ("through" in since) {
        await coordinator.update(earlier.id, { countFor: check.commit, ...(since.through === undefined ? {} : { through: since.through }) })
        await say(`passed on ${short(earlier.commit)}, counts for ${short(check.commit)}: ${(await reusedFrom(options, earlier, check.commit)).why}, reused`)
        return earlier.result!
      }
      because = becauseOf(since)
      wrote.push(say(`passed on ${short(earlier.commit)}; ${short(since.by)} changed '${since.input}': running on ${short(check.commit)}`))
    } else {
      const predicted = changedRead(earlier.prediction, changes)
      if (predicted === undefined) {
        const why = `waiting for the result of run ${ownRun(earlier.run)}. ${howToGoOn}`
        await say(`running on ${short(earlier.commit)}, inputs unchanged: ${why}`)
        await coordinator.waits(check.run, check.stepId, why)
        const done = await waitFor(options, earlier, say).finally(() => coordinator.waits(check.run, check.stepId, null))
        const since = !done.abandoned && done.state === "passed" && done.result ? await changedSince(options, done, check) : undefined
        const read = done.abandoned ? `stopped waiting: ${done.abandoned}`
          : since ? "input" in since ? since.input : undefined
          : done.state === "passed" ? "it passed without a result" : `it ${done.state}`
        if (since && "through" in since) {
          await coordinator.update(done.id, { countFor: check.commit, ...(since.through === undefined ? {} : { through: since.through }) })
          await say(`passed on ${short(done.commit)}, counts for ${short(check.commit)}: inputs unchanged`)
          return done.result!
        }
        because = since && "input" in since ? becauseOf(since) : !done.abandoned && done.state !== "passed" ? notPassed(done) : undefined
        await say(`on ${short(done.commit)} ${done.state === "passed" && done.result && !done.abandoned ? `read '${read}', which ${short(since && "by" in since ? since.by : check.commit)} changed` : read}: running on ${short(check.commit)}`)
      } else {
        because = predicted in notReusable ? undefined : becauseOf({ input: predicted, changes })
        await say(`running on ${short(earlier.commit)}, but ${short(check.commit)} changed '${predicted}': running on ${short(check.commit)}`)
      }
    }
  } else if (earlier) because = notPassed(earlier)
  if (earlier && earlier.state !== "passed" && earlier.state !== "running") wrote.push(say(`${earlier.state} on ${short(earlier.commit)}${earlier.cancelled ? ` (superseded by ${short(earlier.cancelled.by)})` : ""}: running on ${short(check.commit)}`))

  // Run it here, traced, and watch the branch for newer commits.
  const prediction = await coordinator.last(key) ?? await options.fallback?.last(key)
  const id = `${check.run}\n${key}`
  const step = checkStep(check), inTurn = !!options.landed && Object.keys(check.variables ?? {}).length > 0
  if (because) check.because?.(because)
  wrote.push(coordinator.start({ id, key, step, label, at: Date.now(), run: check.run, commit: check.commit, ...(options.installed ? { installed: options.installed } : {}), ...(options.version ? { version: options.version } : {}), ...(because ? { because } : {}), ...(inTurn ? { inTurn } : {}), ...(check.container ? { container: check.container } : {}), ...(check.variables ? { variables: check.variables } : {}), ...(prediction ? { prediction } : {}), state: "running", countsFor: [] }))
  if (inTurn) {
    await Promise.all(wrote)
    await turn(options, check, id, say)
    // Its own run was stopped while it waited: it ships nothing. (No answer: it has its turn, so it runs.)
    if ((await coordinator.attempt(id))?.state !== "running" || await options.alive?.(check.run).catch(() => true) === false) {
      await coordinator.update(id, { state: "failed", abandoned: `run ${check.run} was stopped before its turn` })
      await say("its run was stopped before its turn: not run")
      return { exitCode: supersededExitCode, stdout: "", stderr: "effect-ci: its run was stopped before its turn: not run\n" }
    }
    const landed = options.forced ? [] : await options.landed!()
    const newer = await coordinator.passedFor(step, landed.slice(0, Math.max(0, landed.indexOf(check.commit))))
    if (newer) {
      const reason = `${short(newer)} landed after ${short(check.commit)} and already passed this step: not run, so it never replaces what ${short(newer)} shipped`
      await coordinator.update(id, { state: "cancelled", cancelled: { by: newer, input: "it landed later" } })
      await say(reason)
      return { exitCode: supersededExitCode, stdout: "", stderr: `effect-ci: ${reason}\n` }
    }
  }
  wrote.push(say(`running on ${short(check.commit)}, ${prediction ? `predicted reads: ${Object.keys(unpackReads(prediction)?.files ?? {}).slice(0, 3).map(path => `'${path}'`).join(", ")}` : "no trace yet"}`))
  const tracer = options.tracer ?? "/usr/local/bin/effect-ci-trace"
  // What a check leaves running could change its record. Only Linux, where a host's checks run, can find it all.
  const endLeftovers = " $([ ! -d /proc/self ] || echo --end-leftovers)"
  const tracePath = `.effect-ci/cache/supersede-${crypto.randomUUID()}.json`
  // A check that can't run under a tracer (it starts its own) runs as is: no reads, so it counts as changed.
  // In another image than the host chose (`fallbackImage`): its pass counts for no other run.
  const otherImage = "ran in another image"
  // What a pass there or without a tracer that can start leaves in its trace's place: nothing may reuse it.
  const leave = (incomplete: string) => `{ mkdir -p .effect-ci/cache && echo ${quote(JSON.stringify({ incomplete }))} > ${quote(tracePath)}; }; `
  const marked = `[ ! -e ${CIInternal.otherImageFile} ] || ${leave(otherImage)}`
  const beforePath = `${tracePath}.before`
  // As they are when it starts, whatever changes meanwhile.
  const subscribed = subscription(options.subscribe)
  const [plain] = await Promise.all([options.variables?.plain?.(), subscribed, ...wrote]).catch(async error => {
    await subscribed.then(({ close }) => close(), () => undefined)
    throw error
  })
  const variablesPath = `.effect-ci/cache/variables-${crypto.randomUUID()}.json`
  const kept = await keptBuild(options, check).catch(error => { console.warn("[kept-build] not looked up", String(error)); return undefined })
  const brings = kept ? `export ${CIInternal.broughtVariable}=${quote(JSON.stringify("no" in kept ? kept : { id: kept.id, path: broughtPath, said: kept.said }))}; ` : ""
  // Given a secret, or what the run's questions answered, what it writes is never kept.
  const work = check.files && plain && Object.values(check.variables ?? {}).every(({ secret, seen }) => secret && seen === null) ? lineOf(CIInternal.keptWorkMark, check.command) : undefined
  const report = plain ? `mkdir -p .effect-ci/cache && export ${CIInternal.hostVariablesName}="$PWD/${variablesPath}"; ` : ""
  // What this does around the check's own command, for `ci profile` (setup-times.ts `insideSpans`): each since the one before.
  const calls = `made() { [ -z "$${CIInternal.callsName}" ] || { n=$(date +%s%3N); [ -z "$1" ] || printf '["%s",%s,%s]\\n' "$1" "$m" "$n" >>"$${CIInternal.callsName}"; m=$n; }; }; made; `
  const replays = options.tasks && !fresh && !mayShip(check) ? cacheVariables(options.tasks.url, "read") : ""
  const traced = calls + replays + brings + report + marked + (check.command.includes(untracedCheckMarker) ? "" : `${describeCheckout(check.root, beforePath)}made "git ls-files --others"; `) + (check.command.includes(untracedCheckMarker) ? `/bin/sh -c ${quote(check.command)}`
    : `if [ -x ${quote(tracer)} ] && [ ! -e ${CIInternal.otherImageFile} ]; then mkdir -p .effect-ci/cache; checked=$(git -C ${quote(check.root)} rev-parse HEAD 2>/dev/null); ` +
      // Built for a newer glibc than this image has, or for glibc and this is musl: the check runs without it.
      `if EFFECT_CI_TRACED=1 ${quote(tracer)}${endLeftovers} ${quote(`${tracePath}.probe`)} /bin/sh -c : >/dev/null 2>&1; then rm -f ${quote(`${tracePath}.probe`)}*; made "fspy: does it start here"; ${startLook}EFFECT_CI_TRACED=1 EFFECT_CI_TRACE_GIT=1 ${quote(tracer)}${endLeftovers} ${quote(tracePath)} /bin/sh -c ${quote(check.command)}; c=$?; ${endLook}made\nrm -f ${quote(readsFile(tracePath))}\n${followTrace(tracePath, check.root, installTracePath, '"$checked"', work ? `${summarizer} keep` : summarizer)}made "node: what it read"; (exit $c); ` +
      `else ${leave(CIInternal.tracerCannotStart)}/bin/sh -c ${quote(check.command)}; fi; ` +
    `else /bin/sh -c ${quote(check.command)}; fi` +
    // The Object that reads these has 128 MB, for all the checks it shares it with. It reads the summary, or all the rest without one.
    `; status=$?; f=${quote(readsFile(tracePath))}; [ -s "$f" ] || f='.effect-ci/cache/supersede-*'; [ "$(cat $f 2>/dev/null | wc -c)" -le ${traceLimit} ] || { rm -f ${quote(readsFile(tracePath))}; ${sayTooMany(check.root, tracePath)} || ${leave(`it and its install read ${tooManyFiles}`)}}; exit $status`)
  let current = check.commit
  let finished = false
  /** A new branch head: the check keeps running for it, or it is superseded. */
  const consider = async (head: string | undefined): Promise<{ readonly head: string; readonly input: string } | undefined> => {
    if (finished || !head || head === current || head === check.commit) return undefined
    if (options.protected) {
      await say(`${short(head)} landed on ${options.branch}, the protected branch: never cancelled, keeps running for ${short(check.commit)}`)
    } else {
      const input = changedRead(prediction, await changesFor(options, check, current, head))
      if (input !== undefined) return { head, input }
      // That commit's own run compares what it is answered.
      if (answersIn(check.variables).length) return undefined
      await coordinator.update(id, { countFor: head })
      await say(`${short(head)} landed on ${options.branch}, inputs unchanged: keeps running for ${short(head)}`)
    }
    current = head
    return undefined
  }
  const events = await subscribed
  const watching = (async (): Promise<{ readonly head: string; readonly input: string } | undefined> => {
    // A push before this check subscribed: the head, read once.
    const superseded = await consider(await coordinator.head().catch(() => undefined))
    if (superseded) return superseded
    for (let event = await events.next(); event; event = await events.next()) {
      const superseded = "head" in event ? await consider(event.head) : undefined
      if (superseded) return superseded
    }
    return undefined
  })()
  const running = check.execute(traced, id)
  const outcome = await Promise.race([
    running.then(result => ({ result }), (error: unknown) => ({ error })),
    watching.then(superseded => superseded ? { superseded } : new Promise<never>(() => {})),
  ])
  finished = true
  const closed = events.close()
  if ("superseded" in outcome) {
    const { head, input } = outcome.superseded
    running.catch(() => undefined)
    await closed
    await check.interrupt(`Superseded by ${head}`).catch(() => undefined)
    const reason = `superseded by ${short(head)}: ${changedText(input)}, cancelled; the run for ${short(head)} reruns it`
    await coordinator.update(id, { state: "cancelled", cancelled: { by: head, input } })
    await say(reason)
    return { exitCode: supersededExitCode, stdout: "", stderr: `effect-ci: ${reason}\n` }
  }
  if ("error" in outcome) {
    await closed
    // No result is no proof that the command ended, and the next deploy starts once this attempt has.
    // If this fails, the attempt keeps its turn until its run ends (`ended`).
    if (inTurn) await check.interrupt("Its result was lost")
    await coordinator.update(id, { state: "failed" })
    throw outcome.error
  }
  const { result } = outcome
  // Built in the Container: a big check's trace, and its install's, never come here. Without it (another image, an
  // older CLI there), what they say is worked out here.
  // Not read is not missing: the rest was only small enough to read if there is no summary.
  const passed = result.exitCode === 0
  const paths = [readsFile(tracePath), ...(passed && plain ? [variablesPath] : [])]
  const [summarized, variables] = check.readFiles ? await check.readFiles(paths).catch(() => ["not read"])
    : [await check.readFile(paths[0]!).catch(() => "not read"), paths[1] && await check.readFile(paths[1]).catch(() => undefined)]
  let summary = summarized ? summaryOf(summarized) ?? { unknown: "what it read couldn't be read back" } : undefined
  if (!summary) try {
    const text = await check.readFile(tracePath)
    const trace = text ? rawTrace(text) : undefined
    const before = trace && !trace.incomplete ? await checkoutBefore(await check.readFile(beforePath), check.readFile) : undefined
    summary = keptReads(check.root, check.cwd, trace, before)
  } catch { summary = keptReads(check.root, check.cwd, undefined, undefined) }
  const { incomplete, unknown, tools, files, tasks } = summary
  // Its own CLI never opened what the brought step read, and depends on it all the same.
  const reads = kept && "build" in kept ? withReads(summary.reads, kept.build.reads) : summary.reads
  const names = passed && plain ? reportedNames(variables) : undefined
  const read = names && { variables: { ...kept && "build" in kept ? kept.build.files.variables : {}, ...await plainOf(options, names, plain!), ...check.variables }, reported: true as const }
  const ended = { state: passed ? "passed" : "failed", ...(reads ? { reads } : {}), ...(tools ? { tools } : {}), ...read, ...(incomplete === otherImage || incomplete === CIInternal.tracerCannotStart ? {} : { result }) } as const
  // For every other branch too, but not a pass that doesn't say what it read. That a step failed on the default branch counts there also when its
  // pass wouldn't: then no older pass of the same content does.
  const everywhere = !runsAlways(check) && !check.command.includes(CIInternal.planCheckMarker) && (passed ? reads && await byContent(options, check) : !mayShip(check)) ? options.shared : undefined
  const saved = coordinator.update(id, ended).then(async () => {
    const attempt = everywhere && await coordinator.attempt(id)
    if (attempt) await everywhere!.keep(attempt)
  })
  const note = async () => {
    if (!reads && (passed || unknown === noTrace)) await say(`${passed ? "passed" : "failed"} untraced: ${unknown}`)
    if (!passed || current === check.commit) return say(`${passed ? "passed" : `failed (exit ${result.exitCode})`} on ${short(check.commit)}`)
    // Commits landed while it ran: check its real reads against everything they changed.
    const input = changedRead(reads, await changesFor(options, check, check.commit, current))
    await say(input === undefined
      ? `passed on ${short(check.commit)}, counts for ${short(current)}: inputs unchanged`
      : `passed on ${short(check.commit)}; read '${input}', which ${short(current)} changed: the run for ${short(current)} reruns it`)
  }
  // The result leaves only once its record is there.
  await Promise.all([saved, closed, note().finally(() => saved)])
  if (work && passed && reads && names && files) {
    const made = (files: NonNullable<CheckAttempt["files"]>) => Promise.all([coordinator.update(id, { files }), everywhere?.update(id, { files })])
    if ("no" in files) await made(files)
    else check.files!.keep(buildFile(tracePath), files.size, async file => void await made("no" in file ? file : { ...file, at: Date.now(), work,
      variables: await plainOf(options, [...new Set([...names, ...Object.keys(check.variables ?? {})])], plain!) }))
  }
  if (options.tasks && tasks && passed && !mayShip(check)) {
    if ("no" in tasks) await say(`Vite+'s results aren't shared: ${tasks.no}`)
    else options.tasks.fill(fillCommand(options.tasks.url, tasks.commands))
  }
  if (!passed && kept && "build" in kept && result.stdout.includes(kept.said))
    return { ...result, stderr: `${result.stderr}effect-ci: '${kept.id}' was ${kept.said}. Only what it wrote in the project is here, nothing from the home folder or /tmp\n` }
  // Whoever pushed sees why it runs every time.
  return passed && unknown?.endsWith(tooManyFiles) ? { ...result, stderr: `${result.stderr}effect-ci: ${unknown}: it runs again on every push\n` } : result
}
