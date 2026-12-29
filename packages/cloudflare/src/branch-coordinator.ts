import { DurableObject } from "cloudflare:workers"
import { BranchState, type BranchCoordinatorApi, type BranchEvent, type CheckAttempt, type VariableSeal, type Waiter } from "./branch-supersede.ts"

/** A watcher answers whether it still listens. */
interface Watcher { branchEvent(event: BranchEvent): Promise<boolean> }

/** Returns once its Container is gone; throws when it can't tell. */
interface Stoppable { stopCheck(reason: string): Promise<void> }

/** Each watcher with the generation of its last `watch`, so a "no longer listening" answer from
 * before a watcher subscribed again never drops it. */
type Watchers = Record<string, number>
const watchersOf = (stored: Watchers | undefined): Watchers => ({ ...stored })
const sleep = (milliseconds: number) => new Promise(resolve => setTimeout(resolve, milliseconds))

/** One per repository and branch (`branchCoordinator`): its `BranchState`, shared by the branch's runs.
 * It pushes each new head and each finished attempt to its watchers (the checks' Containers). */
export class BranchCoordinator extends DurableObject implements BranchCoordinatorApi, VariableSeal {
  readonly #state = new BranchState(this.ctx.storage, async (container, reason) => {
    const namespace = (this.ctx.exports as unknown as { WorkspaceContainer: DurableObjectNamespace }).WorkspaceContainer
    await (namespace.get(namespace.idFromString(container)) as unknown as Stoppable).stopCheck(reason)
  })
  async push(commit: string, replaced?: string) {
    const previous = await this.#state.push(commit, replaced)
    if (previous !== commit && await this.#state.head() === commit) this.#notify({ head: commit })
    return previous
  }
  head() { return this.#state.head() }
  last(key: string) { return this.#state.last(key) }
  latest(key: string, run: string, ended?: boolean) { return this.#state.latest(key, run, ended) }
  answers(key: string, run: string) { return this.#state.answers(key, run) }
  since(id: string, asking?: string) { return this.#state.since(id, asking) }
  attempt(id: string) { return this.#state.attempt(id) }
  replaced(run: string) { return this.#state.replaced(run) }
  waits(run: string, stepId: string, why: string | null) { return this.#state.waits(run, stepId, why) }
  waiting(run: string) { return this.#state.waiting(run) }
  ahead(id: string) { return this.#state.ahead(id) }
  ran(step: string) { return this.#state.ran(step) }
  passedFor(step: string, commits: ReadonlyArray<string>) { return this.#state.passedFor(step, commits) }
  previous(step: string, run: string) { return this.#state.previous(step, run) }
  start(attempt: CheckAttempt) { return this.#state.start(attempt) }
  keep(attempt: CheckAttempt) { return this.#state.keep(attempt) }
  async update(id: string, patch: Parameters<BranchCoordinatorApi["update"]>[1]) {
    await this.#state.update(id, patch)
    const attempt = patch.state && patch.state !== "running" ? await this.#state.attempt(id) : undefined
    if (attempt) this.#over(attempt)
  }
  tell(id: string, waiter: Waiter) { return this.#state.tell(id, waiter) }
  async ended(run: string) {
    const ended = await this.#state.ended(run)
    for (const attempt of ended) this.#over(attempt)
    return ended
  }
  log(line: string) { return this.#state.log(line) }
  seal(values: Readonly<Record<string, string | null>>) { return this.#state.seal(values) }
  timeline() { return this.#state.timeline() }

  async watch(watcher: string) {
    const watchers = watchersOf(await this.ctx.storage.get("watchers"))
    const generation = (await this.ctx.storage.get<number>("watchGeneration") ?? 0) + 1
    await this.ctx.storage.put({ watchers: { ...watchers, [watcher]: generation }, watchGeneration: generation })
  }
  async unwatch(watcher: string, generation?: number) {
    const watchers = watchersOf(await this.ctx.storage.get("watchers"))
    if (!(watcher in watchers) || (generation !== undefined && watchers[watcher] !== generation)) return
    delete watchers[watcher]
    await this.ctx.storage.put("watchers", watchers)
  }

  /** Sends a run that waits with no Container its event. A host binds its Workflow here. */
  protected async notifyRun(_run: string, _type: string): Promise<void> { throw new Error("This host has no Workflow to tell") }

  #over(attempt: CheckAttempt) {
    this.#notify({ attempt })
    this.ctx.waitUntil((async () => {
      const waiters = await this.#state.waiters(attempt.id)
      if (!waiters.length) return
      await Promise.all(waiters.map(async ({ run, event }) => {
        for (let again = 0; again < 5; again++) try { return await this.notifyRun(run, event) } catch (error) {
          // It ended, or it asks again by itself when its wait does.
          if (again === 4) console.warn("[branch-coordinator] a waiting run was not told", { run, error: String(error) })
          else await sleep(500 * 2 ** again)
        }
      }))
      await this.#state.told(attempt.id)
    })())
  }

  #notify(event: BranchEvent) {
    const namespace = (this.ctx.exports as unknown as { WorkspaceContainer?: DurableObjectNamespace }).WorkspaceContainer
    if (!namespace) return
    this.ctx.waitUntil((async () => {
      const watchers = watchersOf(await this.ctx.storage.get("watchers"))
      await Promise.all(Object.entries(watchers).map(async ([watcher, generation]) => {
        const stub = namespace.get(namespace.idFromString(watcher)) as unknown as Watcher
        for (let attempt = 0; ; attempt++) {
          try {
            // A watcher that no longer listens (its check ended, or its Object restarted) is dropped.
            if (await stub.branchEvent(event) !== true) await this.unwatch(watcher, generation)
            return
          } catch (error) {
            // A Durable Object can always be reached: a failure is transient. Retried, and the
            // watcher kept: a dropped event or watcher leaves a waiting check deaf, with no poll.
            if (attempt === 4) { console.error("[branch-coordinator] could not send an event", { error: String(error) }); return }
            await sleep(500 * 2 ** attempt)
          }
        }
      }))
    })())
  }
}
