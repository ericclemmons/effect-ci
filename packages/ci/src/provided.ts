// The Effect services ci.ts provides around its steps (`deploy.pipe(Effect.provideService(Stage, "production"))`). A host runs
// a step by its id, away from the code around it, so a plan notes them and the run by id gives the step the same ones.
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import { isDeepStrictEqual } from "node:util"

/** By key. */
export type Services = ReadonlyMap<string, unknown>

/** What Effect itself puts around code, or what only says how a run is logged. Nobody provided it for a step's work. */
const effects = new Set(["effect/Scope", "effect/Layer/CurrentMemoMap", "effect/Layer/unwrap", "effect/Schedule/CurrentMetadata", "effect/ExecutionPlan/CurrentMetadata", "effect/Logger/CurrentLoggers", "effect/Logger/LogToStderr"])
const own = (key: string) => key.startsWith("@effect-ci/") || key.startsWith("effect-ci/") || key.startsWith("effect/References/") || key.startsWith("effect/Tracer") || key.startsWith("effect/Scheduler") || key.startsWith("effect/Cause/") || key.startsWith("effect/Metric/") || effects.has(key)

/** What `now` has that `before`, around the whole workflow, doesn't. */
export const servicesIn = (now: Context.Context<never>, before: Services): Services =>
  new Map([...now.mapUnsafe].filter(([key, value]) => !own(key) && !(before.has(key) && Object.is(before.get(key), value))))

/** `effect` with `services`, and no other of the project's. */
export const withServices = <A, E, R>(effect: Effect.Effect<A, E, R>, services: Services, before: Services): Effect.Effect<A, E, R> => Effect.updateContext(effect, (now: Context.Context<R>) => {
  const all = new Map(now.mapUnsafe)
  for (const key of servicesIn(now as Context.Context<never>, before).keys()) if (before.has(key)) all.set(key, before.get(key)); else all.delete(key)
  for (const [key, value] of services) all.set(key, value)
  return Context.makeUnsafe<R>(all)
})

/** Text, numbers and what is made of them: a setting. Not something that does things. */
const isData = (value: unknown, seen = new Set<unknown>()): boolean => {
  if (typeof value === "function") return false
  if (typeof value !== "object" || value === null || seen.has(value)) return true
  seen.add(value)
  const prototype = Object.getPrototypeOf(value) as unknown
  return (Array.isArray(value) || prototype === Object.prototype || prototype === null) && Object.values(value).every((item) => isData(item, seen))
}
/** Whether a step may do something else with `some` than with `others`. One that needs a service that only one of them has fails
 * without it, so it is no setting with a default. */
export const differ = (some: Services, others: Services): boolean => [...new Set([...some.keys(), ...others.keys()])].some((key) =>
  some.has(key) && others.has(key) ? !isDeepStrictEqual(some.get(key), others.get(key)) : isData(some.has(key) ? some.get(key) : others.get(key)))
