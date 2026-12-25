/**
 * What the project's code gives a step through Effect (`Effect.provideService`, a layer, a `ConfigProvider`). No command, file or variable
 * shows it, and the step may do something else with it. So each body is started with a note of its own context, and a step it asks for in
 * another one was given something.
 */
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { ParentSpan } from "effect/Tracer"
import * as Scope from "effect/Scope"

const Started = Context.Reference<Context.Context<never> | undefined>("@effect-ci/Started", { defaultValue: () => undefined })
/** The name of what this step, or one that asks for it, was given. */
export const Given = Context.Reference<string | undefined>("@effect-ci/Given", { defaultValue: () => undefined })

/** A body of the project's code, or the workflow's. Innermost: what is provided inside it, the project provides. */
export const startsBody = <A, E, R>(body: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  Effect.provideServiceEffect(body, Started, Effect.context<never>())

/** They change by themselves, and hold nothing of the project's. A Container's size is no input, and any layer brings its memo map. */
const own = new Set<string>([Started.key, "@effect-ci/Asking", "@effect-ci/Together", "@effect-ci/StepServices", "@effect-ci/Looked", "@effect-ci/Container", "@effect-ci/Signed", "@effect-ci/Trusted", Layer.CurrentMemoMap.key, ParentSpan.key, Scope.Scope.key])

/** For a step that is asked for: the first thing that differs from what the body around it was started with. */
export const given = Effect.flatMap(Effect.context<never>(), (context) => Effect.map(Effect.all([Started, Given]), ([started, before]) => {
  if (before !== undefined) return before
  if (!started) return "something it was started with"
  // Copies: a step's own notes what is looked up in it (provided.ts).
  const now = new Map([...context.mapUnsafe]), then = new Map([...started.mapUnsafe])
  return [...new Set([...now.keys(), ...then.keys()])].find((key) => !own.has(key) && now.get(key) !== then.get(key))
}))

const names = Symbol.for("effect-ci/givenSteps")
/** The steps of this run the workflow itself gave something. One process, however many copies of this module. */
export const givenSteps: Set<string> = ((globalThis as { [key: symbol]: unknown })[names] ??= new Set()) as Set<string>
