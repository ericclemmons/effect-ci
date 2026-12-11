import { DurableObject } from "cloudflare:workers"
import { BranchState, type BranchCoordinatorApi, type CheckAttempt } from "./branch-supersede.ts"

/** One per repository and branch (`branchCoordinator`): its `BranchState`, shared by the branch's runs. */
export class BranchCoordinator extends DurableObject implements BranchCoordinatorApi {
  readonly #state = new BranchState(this.ctx.storage)
  push(commit: string) { return this.#state.push(commit) }
  head() { return this.#state.head() }
  last(key: string) { return this.#state.last(key) }
  latest(key: string, run: string) { return this.#state.latest(key, run) }
  attempt(id: string) { return this.#state.attempt(id) }
  start(attempt: CheckAttempt) { return this.#state.start(attempt) }
  update(id: string, patch: Parameters<BranchCoordinatorApi["update"]>[1]) { return this.#state.update(id, patch) }
  log(line: string) { return this.#state.log(line) }
  timeline() { return this.#state.timeline() }
}


