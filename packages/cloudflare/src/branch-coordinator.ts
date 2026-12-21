import { DurableObject } from "cloudflare:workers"
import { BranchState, type BranchCoordinatorApi, type BranchEvent, type CheckAttempt } from "./branch-supersede.ts"

interface Watcher { branchEvent(event: BranchEvent): Promise<void> }

/** One per repository and branch (`branchCoordinator`): its `BranchState`, shared by the branch's runs.
 * It pushes each new head and each finished attempt to its watchers (the checks' Containers). */
export class BranchCoordinator extends DurableObject implements BranchCoordinatorApi {
  readonly #state = new BranchState(this.ctx.storage)
  async push(commit: string) {
    const previous = await this.#state.push(commit)
    if (previous !== commit && await this.#state.head() === commit) this.#notify({ head: commit })
    return previous
  }
  head() { return this.#state.head() }
  last(key: string) { return this.#state.last(key) }
  latest(key: string, run: string) { return this.#state.latest(key, run) }
  attempt(id: string) { return this.#state.attempt(id) }
  start(attempt: CheckAttempt) { return this.#state.start(attempt) }
  async update(id: string, patch: Parameters<BranchCoordinatorApi["update"]>[1]) {
    await this.#state.update(id, patch)
    const attempt = patch.state && patch.state !== "running" ? await this.#state.attempt(id) : undefined
    if (attempt) this.#notify({ attempt })
  }
  async ended(run: string) {
    const ended = await this.#state.ended(run)
    for (const attempt of ended) this.#notify({ attempt })
    return ended
  }
  log(line: string) { return this.#state.log(line) }
  timeline() { return this.#state.timeline() }

  async watch(watcher: string) {
    const watchers = new Set(await this.ctx.storage.get<ReadonlyArray<string>>("watchers") ?? [])
    watchers.add(watcher)
    await this.ctx.storage.put("watchers", [...watchers])
  }
  async unwatch(watcher: string) {
    const watchers = (await this.ctx.storage.get<ReadonlyArray<string>>("watchers") ?? []).filter(id => id !== watcher)
    await this.ctx.storage.put("watchers", watchers)
  }

  #notify(event: BranchEvent) {
    const namespace = (this.ctx.exports as unknown as { WorkspaceContainer?: DurableObjectNamespace }).WorkspaceContainer
    if (!namespace) return
    this.ctx.waitUntil((async () => {
      for (const watcher of await this.ctx.storage.get<ReadonlyArray<string>>("watchers") ?? []) {
        const stub = namespace.get(namespace.idFromString(watcher)) as unknown as Watcher
        // A watcher that can't be reached is gone: its check ended with its Container.
        await stub.branchEvent(event).catch(() => this.unwatch(watcher))
      }
    })())
  }
}
