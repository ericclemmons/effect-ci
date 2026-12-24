// A hosted run that asked for an approval stops, and starts again with the answer. Until then nothing may go on without
// it, and no code of the workflow may take the wait for a failure (`Effect.catch`, `Effect.retry`). So the step that asked
// never returns, what already runs beside it finishes, and then the run ends from outside the workflow's code.
import * as Context from "effect/Context"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"

export type Waits = ReturnType<typeof makeWaits>
export const Waiting = Context.Reference<Waits | undefined>("@effect-ci/Waiting", { defaultValue: () => undefined })
const never = Effect.interruptible(Effect.never)

export const makeWaits = (stopped: Deferred.Deferred<never, unknown>) => {
  const asked = new Set<string>(), running = new Set<string>(), demands = new Set<{ readonly by: string; readonly id: string }>()
  /** Steps that waited for the answer, themselves or through others: they start nothing more, even if they stop waiting. */
  const held = new Set<string>()
  /** Steps that ran because the run stopped, such as cleanup. */
  const late = new Set<string>(), before = new Set<string>()
  let error: unknown, over = false, commands = 0
  const holds = (id: string, seen: ReadonlySet<string> = new Set()): boolean => asked.has(id) ||
    (!seen.has(id) && [...demands].some((demand) => demand.by === id && holds(demand.id, new Set([...seen, id]))))
  const settle = Effect.suspend(() => {
    if (!asked.size || over) return Effect.void
    for (const id of running) if (holds(id)) held.add(id)
    if (commands || [...running].some((id) => !held.has(id))) return Effect.void
    over = true
    return Effect.asVoid(Deferred.fail(stopped, error))
  })
  const goesOn = (by: string) => !asked.size || over || (by !== "$workflow" && !held.has(by))
  return {
    stopped,
    /** Why the run waits, once it does. */
    error: () => error,
    /** Whether what the step did still counts after the answer. Cleanup runs again at the end. */
    keeps: (id: string) => !late.has(id),
    ask: (id: string, asks: unknown) => Effect.suspend(() => { error ??= asks; asked.add(id); return Effect.andThen(settle, never) }),
    /** `by` needs step `id`. */
    demand: <A, E, R>(by: string, id: string, effect: Effect.Effect<A, E, R>) => Effect.suspend((): Effect.Effect<A, E, R> => {
      if (!goesOn(by)) return never
      if (!over) before.add(id)
      else if (!before.has(id)) late.add(id)
      const demand = { by, id }
      demands.add(demand)
      return Effect.andThen(settle, effect).pipe(Effect.ensuring(Effect.sync(() => { demands.delete(demand) })))
    }),
    /** Step `id` started its own work, and ended. */
    starts: (id: string) => { running.add(id) },
    ends: (id: string) => Effect.andThen(Effect.sync(() => { running.delete(id) }), settle),
    command: <A, E, R>(by: string, effect: Effect.Effect<A, E, R>) => Effect.suspend((): Effect.Effect<A, E, R> => {
      if (!goesOn(by)) return never
      commands++
      return effect.pipe(Effect.ensuring(Effect.andThen(Effect.sync(() => { commands-- }), settle)))
    }),
  }
}
