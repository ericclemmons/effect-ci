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

const lookedKey = "@effect-ci/Looked"
/** Says which services are looked up in it, by key, also one that isn't there. */
class Looked extends Map<string, unknown> {
  readonly #looked: (key: string) => void
  constructor(services: Services, looked: (key: string) => void) {
    // Effect drops an empty one.
    super([[lookedKey, true], ...services])
    this.#looked = looked
  }
  override get(key: string): unknown {
    this.#looked(key)
    return super.get(key)
  }
}
/** `effect`, which tells `looked` each service of the project it looks up. The rest is laid over those, so what is provided inside
 * `effect` is added to them too, and never said. */
export const notesLooked = <A, E, R>(effect: Effect.Effect<A, E, R>, before: () => Services, looked: (key: string) => void): Effect.Effect<A, E, R> => Effect.updateContext(effect, (now: Context.Context<R>) => {
  const services = servicesIn(now as Context.Context<never>, before()), rest = new Map([...now.mapUnsafe].filter(([key]) => key !== lookedKey && !services.has(key)))
  return Context.merge(Context.makeUnsafe<R>(new Looked(services, looked), { maxDepth: 256 }), Context.makeUnsafe<R>(rest))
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

/** One place that asks for a step, and what it provides there. */
export interface Provided { readonly parent: string; readonly services: Services }
/** Step `id` looks up `key` as it was given it, itself or in a step it asks for. */
const looksUp = (id: string, key: string, to: ReadonlyMap<string, ReadonlyArray<Provided>>, looked: ReadonlyMap<string, ReadonlySet<string>>, seen = new Set<string>()): boolean => {
  if (looked.get(id)?.has(key)) return true
  if (seen.has(id)) return false
  seen.add(id)
  const given = to.get(id)?.[0]?.services.get(key)
  return [...to].some(([other, demands]) => demands.some(({ parent, services }) => parent === id && Object.is(services.get(key), given)) && looksUp(other, key, to, looked, seen))
}
/** Why step `id`, which runs once, can't be right for all that ask for it: it uses a service that they don't all provide, or as another
 * setting. Two that do things may be the same one, made twice (a layer provided in two places). */
export const givenUnlike = (id: string, to: ReadonlyMap<string, ReadonlyArray<Provided>>, looked: ReadonlyMap<string, ReadonlySet<string>>): string | undefined => {
  const demands = to.get(id) ?? []
  if (demands.length < 2) return undefined
  const names = (from: ReadonlyArray<Provided>) => [...new Set(from.map(({ parent }) => parent === "$workflow" ? "the workflow" : parent))].join(" and ")
  for (const key of new Set(demands.flatMap(({ services }) => [...services.keys()]))) {
    const some = demands.filter(({ services }) => services.has(key)), others = demands.filter(({ services }) => !services.has(key))
    const first = some[0]!.services.get(key), unlike = some.filter(({ services }) => isData(first) && isData(services.get(key)) && !isDeepStrictEqual(services.get(key), first))
    if (!(others.length || unlike.length) || !looksUp(id, key, to, looked)) continue
    const who = others.length ? `${names(some)} provides it, ${names(others)} doesn't` : `${names([some[0]!])} and ${names(unlike)} provide different values`
    return `Step ${id} runs once and uses the service ${key}: ${who}. Provide the same value in both places, or inside ${id}. If you want both, make two steps`
  }
  return undefined
}
