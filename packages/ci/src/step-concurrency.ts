import * as Effect from "effect/Effect"
import type { WorkflowEventShape } from "./index.ts"

export interface StepConcurrency {
  readonly group: string | ((event: WorkflowEventShape) => string)
  readonly cancelInProgress?: boolean | ((event: WorkflowEventShape) => boolean)
  readonly queue?: "single" | "max"
  readonly skipIfBusy?: boolean
}

export type GroupRequest = {
  readonly id: string
  readonly operation: "enter" | "leave" | "read"
  readonly queue?: "single" | "max"
  readonly cancel?: boolean
  readonly skip?: boolean
}
export type GroupState = { readonly owner: string; readonly cancel: boolean; readonly pending: readonly string[] }
export type GroupStatus = "running" | "waiting" | "canceled" | "replaced" | "skipped" | "full"

/** A host serializes one transition per repository/group. No I/O under the lock. */
export const transition = (state: GroupState | undefined, request: GroupRequest):
  { state: GroupState | undefined; status: GroupStatus } => {
  const { id, operation } = request
  const owns = state?.owner === id
  const waiting = state?.pending.includes(id)
  if (operation === "leave") {
    if (owns) {
      const [owner, ...pending] = state.pending
      return { state: owner ? { owner, pending, cancel: false } : undefined, status: "replaced" }
    }
    return { state: state && waiting ? { ...state, pending: state.pending.filter(key => key !== id) } : state, status: "replaced" }
  }
  if (operation === "read" || owns || waiting) {
    return { state, status: owns ? state.cancel ? "canceled" : "running" : waiting ? "waiting" : "replaced" }
  }
  if (!state) {
    return { state: { owner: id, pending: [], cancel: false }, status: "running" }
  }
  if (request.skip) {
    return { state, status: "skipped" }
  }
  if (request.queue === "max" && state.pending.length >= 100) {
    return { state, status: "full" }
  }
  return {
    state: {
      owner: state.owner, cancel: state.cancel || !!request.cancel,
      pending: request.queue === "max" ? [...state.pending, id] : [id],
    },
    status: "waiting",
  }
}

export interface StepCoordinator {
  readonly update: (group: string, request: GroupRequest) => Effect.Effect<GroupStatus, unknown>
  readonly changed: (group: string, id: string, previous: GroupStatus) => Effect.Effect<GroupStatus, unknown>
}

/** One coordinator per repository, shared by all runs in this process. */
export const makeStepCoordinator = (): StepCoordinator => {
  const groups = new Map<string, GroupState>()
  const listeners = new Map<string, () => void>()
  return {
    update: (group, request) => Effect.sync(() => {
      const before = groups.get(group)
      const { state, status } = transition(before, request)
      if (state !== before) {
        if (state) {
          groups.set(group, state)
        } else {
          groups.delete(group)
        }
        if (before) {
          for (const id of [before.owner, ...before.pending]) {
            listeners.get(id)?.()
          }
        }
      }
      return status
    }),
    changed: (group, id, previous) => Effect.callback(resume => {
      const notify = () => {
        const { status } = transition(groups.get(group), { id, operation: "read" })
        if (status !== previous) {
          listeners.delete(id)
          resume(Effect.succeed(status))
        }
      }
      listeners.set(id, notify)
      notify()
      return Effect.sync(() => { listeners.delete(id) })
    }),
  }
}

export class StepCanceled extends Error {
  readonly _tag = "StepCanceled"
  readonly reason: GroupStatus
  constructor(group: string, reason: GroupStatus) {
    super(`Step in ${group}: ${reason}`)
    this.reason = reason
  }
}

export const coordinate = <A, E, R>(
  coordinator: StepCoordinator, policy: StepConcurrency, event: WorkflowEventShape,
  body: Effect.Effect<A, E, R>, skip: () => void,
) => Effect.suspend(() => {
  const group = (typeof policy.group === "function" ? policy.group(event) : policy.group).toLowerCase()
  if (!group.trim()) {
    throw new Error("A concurrency group cannot be empty")
  }
  const cancel = typeof policy.cancelInProgress === "function" ? policy.cancelInProgress(event) : policy.cancelInProgress
  const id = crypto.randomUUID()
  // Install release before submitting: even a lost reply must withdraw this ticket.
  return Effect.acquireUseRelease(
    Effect.void,
    () => Effect.gen(function* () {
      const status = yield* Effect.uninterruptible(coordinator.update(group, {
        id, operation: "enter", queue: policy.queue ?? "single", cancel: !!cancel, skip: !!policy.skipIfBusy,
      }))
      if (status === "skipped") {
        skip()
        return undefined
      }
      const admitted = status === "waiting" ? yield* coordinator.changed(group, id, status) : status
      if (admitted !== "running") {
        return yield* Effect.fail(new StepCanceled(group, admitted))
      }
      const canceled = coordinator.changed(group, id, "running").pipe(
        Effect.flatMap(reason => Effect.fail(new StepCanceled(group, reason))),
      )
      return yield* Effect.raceFirst(body, canceled)
    }),
    () => Effect.asVoid(coordinator.update(group, { id, operation: "leave" })),
  )
})
