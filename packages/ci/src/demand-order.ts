import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as Supervisor from "effect/Supervisor"

/**
 * One sequence of demands: the workflow body, an action's body, or a branch
 * forked from one of them (an `Effect.all` with concurrency). Its next demand
 * starts after everything in `frontier` and in the branches forked since.
 */
interface Sequence {
  /** The body itself, not a branch beside others. */
  readonly own: boolean
  /** It started a fiber, or waited for something outside, before its first demand: that may do anything meanwhile. */
  busy: boolean
  frontier: ReadonlyArray<string>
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

const completed = (sequence: Sequence): ReadonlyArray<string> =>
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
  const raced = new WeakSet<Fiber.Fiber<unknown, unknown>>()
  const supervisor: Supervisor.Supervisor = {
    onStart: (fiber, parent) => {
      // The supervisor runs only inside `root`, which provides a sequence.
      const from = parent ? sequences.get(parent) : Context.getUnsafe(fiber.context, CurrentSequence)
      if (!from) return
      from.busy = true
      if (!parent) return void (raced.add(fiber), sequences.set(fiber, from))
      const earlier = from.forks.filter((fork) => fork.resumption !== resumptions.get(parent))
      const sequence: Sequence = {
        own: false, busy: false,
        frontier: [...new Set([...from.frontier, ...earlier.flatMap((fork) => completed(fork.sequence))])],
        forks: [],
      }
      from.forks.push({ sequence, resumption: resumptions.get(parent) })
      sequences.set(fiber, sequence)
    },
    onEnd: () => {},
    onBlock: (fiber, blockedOn) => { const sequence = sequences.get(fiber); if (sequence && !blockedOn) sequence.busy = true },
    onUnblock: (fiber) => { resumptions.set(fiber, {}) },
  }

  return {
    /**
     * Runs the workflow body (with its failure handling) as the root sequence,
     * in a fiber of its own so that the order supervisor sees it wait and resume.
     */
    root: <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
      Effect.forkChild(Effect.withFiber((fiber) => {
        const sequence: Sequence = { own: true, busy: false, frontier: [], forks: [] }
        sequences.set(fiber, sequence)
        return Effect.provideService(effect, CurrentSequence, sequence)
      })).pipe(Effect.flatMap(Fiber.join), Effect.provide(Supervisor.layer(supervisor))),
    /** Runs an action's body, or a rollback, as a sequence of its own that starts empty. */
    sequence: <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> => Effect.withFiber((fiber) => {
      const sequence: Sequence = { own: true, busy: false, frontier: [], forks: [] }
      sequences.set(fiber, sequence)
      return Effect.provideService(effect, CurrentSequence, sequence)
    }),
    /**
     * Records that the current sequence demands `id`, and returns what a first
     * demand must start after. A repeated demand adds no order to `id`; it only
     * completes before the sequence's next demand. `opens`: the body asks for it
     * before it does anything else, and waits for it alone. `behind`: the steps it did before, and nothing
     * else; undefined when that isn't sure. Every demand runs inside `root`, so its fiber has a sequence.
     */
    demand: (id: string, live = true, reached: () => boolean = () => true): Effect.Effect<{ readonly before: ReadonlyArray<string>; readonly holds: boolean; readonly opens: boolean; readonly behind: ReadonlyArray<string> | undefined }> => Effect.yieldNow.pipe(
      // A branch that demands always waits once, so its parent waits for it and
      // resumes before the next `Effect.all`, even when no action waits.
      Effect.andThen(Effect.withFiber((fiber) => {
        const sequence = sequences.get(fiber)!
        const before = [...new Set(completed(sequence))], behind = !sequence.busy && sequence.own && !raced.has(fiber) ? before : undefined, opens = behind?.length === 0
        if (!live || !reached()) {
          // A use the event skips orders nothing: what comes next still waits for what came before it.
          // In a body only a skipped use asked for, the order of its own steps stands.
          if (live) { sequence.frontier = [...new Set([...before, id])]; sequence.forks.length = 0 }
          return Effect.succeed({ before: before.filter((other) => other !== id), holds: false, opens, behind })
        }
        const first = !demanded.has(id)
        demanded.add(id)
        sequence.frontier = first ? [id] : [...new Set([...before, id])]
        sequence.forks.length = 0
        return Effect.succeed({ before: first ? before : [], holds: true, opens, behind })
      })),
    ),
    /** The body is about to ask for its first steps, and waits for them all. */
    opening: Effect.withFiber((fiber) => {
      const sequence = sequences.get(fiber)
      return Effect.succeed(!!sequence && sequence.own && !sequence.busy && !raced.has(fiber) && !completed(sequence).length)
    }),
    /** The body's own code starts here: what the runtime did before isn't its doing. */
    begins: Effect.withFiber((fiber) => {
      const sequence = sequences.get(fiber)
      if (sequence) sequence.busy = false
      return Effect.void
    }),
    demanded: (id: string): boolean => demanded.has(id),
    /** Counts `id` as demanded; false when it already was. */
    mark: (id: string): boolean => !demanded.has(id) && !!demanded.add(id),
  }
}
