import * as Effect from "effect/Effect"
import type { Event } from "./index.ts"

/** A group name, or one built from the event, such as `` event => `deploy-${event.ref}` ``. */
export type StepConcurrency = string | ((event: Event) => string)

export interface GroupEntry {
  readonly id: string
  readonly ref?: string
  readonly sha?: string
}
export type GroupRequest =
  | { readonly operation: "enter"; readonly id: string; readonly ref?: string; readonly sha?: string }
  | { readonly operation: "leave" | "read" | "cancel"; readonly id: string }
/** The owner runs; the pending wait in arrival order. Canceled ids stay until their step leaves. */
export type GroupState = {
  readonly owner?: GroupEntry
  readonly pending: ReadonlyArray<GroupEntry>
  readonly canceled: ReadonlyArray<string>
}
export type GroupStatus = "running" | "waiting" | "canceled" | "full"
export interface GroupRunState extends GroupEntry {
  readonly status: "running" | "waiting"
}

const MAX_PENDING = 100

const status = (state: GroupState | undefined, id: string): GroupStatus =>
  state?.owner?.id === id ? state.canceled.includes(id) ? "canceled" : "running"
    : state?.pending.some(entry => entry.id === id) ? "waiting" : "canceled"

const settle = (state: GroupState): GroupState | undefined =>
  !state.owner && state.pending.length === 0 && state.canceled.length === 0 ? undefined : state

/** A host serializes one transition per repository/group. No I/O under the lock. */
export const transition = (before: GroupState | undefined, request: GroupRequest):
  { state: GroupState | undefined; status: GroupStatus } => {
  const { id } = request
  const state = before ?? { pending: [], canceled: [] }
  const known = state.owner?.id === id || state.pending.some(entry => entry.id === id)
  switch (request.operation) {
    case "read":
      return { state: before, status: status(before, id) }
    case "enter": {
      if (known) return { state: before, status: status(before, id) }
      const entry = { id, ...(request.ref ? { ref: request.ref } : {}), ...(request.sha ? { sha: request.sha } : {}) }
      if (!state.owner) return { state: { ...state, owner: entry }, status: "running" }
      if (state.pending.length >= MAX_PENDING) return { state: before, status: "full" }
      return { state: { ...state, pending: [...state.pending, entry] }, status: "waiting" }
    }
    case "cancel": {
      if (!known || state.canceled.includes(id)) return { state: before, status: status(before, id) }
      const next = { ...state, pending: state.pending.filter(entry => entry.id !== id),
        canceled: [...state.canceled, id].slice(-MAX_PENDING) }
      return { state: next, status: status(next, id) }
    }
    case "leave": {
      const canceled = state.canceled.filter(key => key !== id)
      if (state.owner?.id === id) {
        const [owner, ...pending] = state.pending
        return { state: settle({ ...(owner ? { owner } : {}), pending, canceled }), status: "canceled" }
      }
      return { state: settle({ ...state, pending: state.pending.filter(entry => entry.id !== id), canceled }), status: "canceled" }
    }
  }
}

/** The steps in a group that have not been canceled: the owner first, then the waiting in arrival order. */
export const groupRuns = (state: GroupState | undefined): ReadonlyArray<GroupRunState> => [
  ...state?.owner && !state.canceled.includes(state.owner.id) ? [{ ...state.owner, status: "running" as const }] : [],
  ...(state?.pending ?? []).map(entry => ({ ...entry, status: "waiting" as const })),
]

export interface StepCoordinator {
  readonly update: (group: string, request: GroupRequest) => Effect.Effect<GroupStatus, unknown>
  readonly changed: (group: string, id: string, previous: GroupStatus) => Effect.Effect<GroupStatus, unknown>
  readonly runs: (group: string) => Effect.Effect<ReadonlyArray<GroupRunState>, unknown>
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
        for (const notify of [...listeners.values()]) notify()
      }
      return status
    }),
    changed: (group, id, previous) => Effect.callback(resume => {
      const notify = () => {
        const current = status(groups.get(group), id)
        if (current !== previous) {
          listeners.delete(id)
          resume(Effect.succeed(current))
        }
      }
      listeners.set(id, notify)
      notify()
      return Effect.sync(() => { listeners.delete(id) })
    }),
    runs: group => Effect.sync(() => groupRuns(groups.get(group))),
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

export const groupName = (policy: StepConcurrency, event: Event): string => {
  const group = (typeof policy === "function" ? policy(event) : policy).toLowerCase()
  if (!group.trim()) {
    throw new Error("A concurrency group cannot be empty")
  }
  return group
}

/** Waits for the group's turn, runs the body, and leaves the group however it ends. */
export const coordinate = <A, E, R>(
  coordinator: StepCoordinator, policy: StepConcurrency, event: Event, body: Effect.Effect<A, E, R>,
) => Effect.suspend(() => {
  const group = groupName(policy, event)
  const id = crypto.randomUUID()
  // Install release before submitting: even a lost reply must withdraw this ticket.
  return Effect.acquireUseRelease(
    Effect.void,
    () => Effect.gen(function* () {
      const entered = yield* Effect.uninterruptible(coordinator.update(group, {
        id, operation: "enter", ...(event.ref ? { ref: event.ref } : {}), ...(event.sha ? { sha: event.sha } : {}),
      }))
      const admitted = entered === "waiting" ? yield* coordinator.changed(group, id, entered) : entered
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
