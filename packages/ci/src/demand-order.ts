import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as Supervisor from "effect/Supervisor"

/** One demand for a step. A step asked for twice has two: one may have finished while the other runs. */
export interface Use { readonly id: string }

/**
 * One sequence of demands: the workflow body, an action's body, or a branch
 * forked from one of them (an `Effect.all` with concurrency). Its next demand
 * starts after everything in `frontier` and in the branches forked since.
 */
interface Sequence {
  frontier: ReadonlyArray<Use>
  readonly forks: Array<Fork>
}

/** A branch, and its parent's resumption when it forked. */
interface Fork {
  readonly sequence: Sequence
  readonly resumption: object | undefined
}

/**
 * The sequence a fiber started in. A race (`Effect.timeout`) runs its effect in a
 * fiber the supervisor sees without a parent; that fiber continues its parent's
 * sequence, which waits for it.
 */
const CurrentSequence = Context.Service<Sequence>("effect-ci/DemandSequence")

const completed = (sequence: Sequence): ReadonlyArray<Use> =>
  [...sequence.frontier, ...sequence.forks.flatMap((fork) => completed(fork.sequence))]

/**
 * Orders demands by program structure, so plan mode and execution record the
 * same edges. `yield* a(); yield* b()` orders b after a. A branch starts from
 * its parent's frontier and knows nothing of its siblings: the branches of one
 * `Effect.all` fork while the parent waits for them, so a branch forked before
 * the parent last resumed belongs to an earlier `Effect.all` and is complete.
 * The parent's next demand follows every branch.
 */
export const makeDemandOrder = () => {
  const sequences = new WeakMap<Fiber.Fiber<unknown, unknown>, Sequence>()
  // A fresh token each time a fiber resumes from waiting.
  const resumptions = new WeakMap<Fiber.Fiber<unknown, unknown>, object>()
  const demanded = new Set<string>()
  const supervisor: Supervisor.Supervisor = {
    onStart: (fiber, parent) => {
      // The supervisor runs only inside `root`, which provides a sequence.
      if (!parent) return void sequences.set(fiber, Context.getUnsafe(fiber.context, CurrentSequence))
      const from = sequences.get(parent)
      if (!from) return
      const earlier = from.forks.filter((fork) => fork.resumption !== resumptions.get(parent))
      const sequence: Sequence = {
        frontier: [...new Set([...from.frontier, ...earlier.flatMap((fork) => completed(fork.sequence))])],
        forks: [],
      }
      from.forks.push({ sequence, resumption: resumptions.get(parent) })
      sequences.set(fiber, sequence)
    },
    onEnd: () => {},
    onBlock: () => {},
    onUnblock: (fiber) => { resumptions.set(fiber, {}) },
  }

  return {
    /**
     * Runs the workflow body (with its failure handling) as the root sequence,
     * in a fiber of its own so that the order supervisor sees it wait and resume.
     */
    root: <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
      Effect.forkChild(Effect.withFiber((fiber) => {
        const sequence: Sequence = { frontier: [], forks: [] }
        sequences.set(fiber, sequence)
        return Effect.provideService(effect, CurrentSequence, sequence)
      })).pipe(Effect.flatMap(Fiber.join), Effect.provide(Supervisor.layer(supervisor))),
    /** Runs an action's body, or a rollback, as a sequence of its own that starts empty. */
    sequence: <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> => Effect.withFiber((fiber) => {
      const sequence: Sequence = { frontier: [], forks: [] }
      sequences.set(fiber, sequence)
      return Effect.provideService(effect, CurrentSequence, sequence)
    }),
    /**
     * Records that the current sequence demands `id`, and returns what a first
     * demand must start after. A repeated demand adds no order to `id`; it only
     * completes before the sequence's next demand. `completed` is each use the
     * sequence finished by then, and `use` is this one. Every demand runs inside
     * `root`, so its fiber has a sequence.
     */
    demand: (id: string, live = true, reached: () => boolean = () => true): Effect.Effect<{ readonly before: ReadonlyArray<string>; readonly holds: boolean; readonly first: boolean; readonly use: Use; readonly completed: ReadonlyArray<Use> }> => Effect.yieldNow.pipe(
      // A branch that demands always waits once, so its parent waits for it and
      // resumes before the next `Effect.all`, even when no action waits.
      Effect.andThen(Effect.withFiber((fiber) => {
        const sequence = sequences.get(fiber)!
        const finished = [...new Set(completed(sequence))], before = [...new Set(finished.map((use) => use.id))], use: Use = { id }
        if (!live || !reached()) {
          // A use the event skips orders nothing: what comes next still waits for what came before it.
          // In a body only a skipped use asked for, the order of its own steps stands.
          if (live) { sequence.frontier = [...finished, use]; sequence.forks.length = 0 }
          return Effect.succeed({ before: before.filter((other) => other !== id), holds: false, first: false, use, completed: finished })
        }
        const first = !demanded.has(id)
        demanded.add(id)
        sequence.frontier = first ? [use] : [...finished, use]
        sequence.forks.length = 0
        return Effect.succeed({ before: first ? before : [], holds: true, first, use, completed: finished })
      })),
    ),
    demanded: (id: string): boolean => demanded.has(id),
    /** Counts `id` as demanded; false when it already was. */
    mark: (id: string): boolean => !demanded.has(id) && !!demanded.add(id),
  }
}
