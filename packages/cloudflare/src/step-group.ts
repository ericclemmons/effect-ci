import { DurableObject } from "cloudflare:workers"
import * as Effect from "effect/Effect"
import type { StepCoordinator } from "@effect-ci/ci"
import { stepGroupRuns, stepGroupTransition, type GroupRequest, type GroupState, type GroupStatus } from "@effect-ci/ci/internal"

/** One SQLite-backed Durable Object per repository and group. */
export class StepGroup extends DurableObject {
  update(request: GroupRequest): GroupStatus {
    const storage = this.ctx.storage
    return storage.transactionSync(() => {
      const before = storage.kv.get<GroupState>("group")
      const { state, status } = stepGroupTransition(before, request)
      if (before !== state) {
        if (state) {
          storage.kv.put("group", state)
        } else {
          storage.kv.delete("group")
        }
      }
      return status
    })
  }

  runs() {
    return stepGroupRuns(this.ctx.storage.kv.get<GroupState>("group"))
  }
}

/** For live Workers driving CI.run. A lost owner blocks rather than risking two publishers. */
export const stepCoordinator = (namespace: DurableObjectNamespace<StepGroup>, repository: string): StepCoordinator => {
  const group = (name: string) => namespace.getByName(JSON.stringify([repository, name]))
  const update = (name: string, request: GroupRequest) => Effect.tryPromise(() => group(name).update(request))
  return {
    update,
    runs: name => Effect.tryPromise(async () => [...await group(name).runs()]),
    changed: (group, id, previous) => Effect.gen(function* () {
      let status = previous
      while (status === previous) {
        yield* Effect.sleep("1 second")
        status = yield* update(group, { id, operation: "read" })
      }
      return status
    }),
  }
}
