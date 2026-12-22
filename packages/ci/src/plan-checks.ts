import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as Supervisor from "effect/Supervisor"

/** What the workflow's code asks for itself, and what the host has to know to run each in a Container of its own. */
export interface PlanCheck {
  readonly id: string
  /** The code doesn't get to it before these have ended. */
  readonly after: ReadonlyArray<string>
  /** Every step it runs for this event, itself too. */
  readonly runs: ReadonlyArray<string>
  /** When it fails, the code goes on to other steps, or passes, so ask again with what failed: only when the step failed
   * itself (`CI.optional`), or also when something it needs did (`Effect.catch`). */
  readonly recovers?: "own" | "any"
  /** Steps the workflow asks for that no other Container runs: this one runs them, and fails when one of them does,
   * even where its own code goes on without them. */
  readonly needs?: ReadonlyArray<string>
}
/** A check that failed: itself, or because something it needs did. */
export interface FailedCheck { readonly id: string; readonly own: boolean }
export interface PlanChecks {
  /** Every step the code asks for, those that need no Container of their own too. */
  readonly asked: ReadonlyArray<string>
  readonly checks: ReadonlyArray<PlanCheck>
  /** The code passes once these checks do, though others failed. */
  readonly passes: boolean
}

/** How one evaluation of the workflow ends its steps: `blocked` ones never end, `failed` ones fail, the others pass. */
export interface Gate {
  readonly blocked: (id: string) => boolean
  readonly failed: ReadonlyMap<string, FailedCheck>
  /** What the code asked for, in order. */
  readonly reached: Set<string>
  /** The names its own commands took. */
  readonly named: Set<string>
}
/** The error a failed check gives the workflow while the host asks what comes next. */
export class CheckFailed extends Error {
  readonly _tag = "CheckFailed"
  readonly check: FailedCheck
  constructor(check: FailedCheck) { super(`${check.id} failed`); this.check = check }
}

/** Runs `effect` until it ends (whether it passed), or until every fiber in it waits for something in it (undefined). */
export const settled = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<boolean | undefined, never, R> => Effect.suspend(() => {
  const live = new Map<Fiber.Fiber<unknown, unknown>, "runs" | "waits" | "outside">()
  let check = () => {}
  const set = (fiber: Fiber.Fiber<unknown, unknown>, state: "runs" | "waits" | "outside") => { live.set(fiber, state); check() }
  const supervisor: Supervisor.Supervisor = {
    onStart: (fiber) => set(fiber, "runs"),
    onEnd: (fiber) => { live.delete(fiber); check() },
    // A promise or a timer isn't an Effect primitive: it may still go on by itself.
    onBlock: (fiber, blockedOn) => set(fiber, blockedOn === undefined ? "outside" : "waits"),
    onUnblock: (fiber) => set(fiber, "runs"),
  }
  const quiet = Effect.callback<undefined>((resume) => {
    let timer: ReturnType<typeof setTimeout> | undefined
    check = () => {
      clearTimeout(timer)
      const states = [...live.values()]
      if (!states.length || states.includes("runs")) return
      // A timer or a promise that takes this long counts as open too: what comes after it waits for more, never for less.
      if (states.includes("outside")) timer = setTimeout(() => resume(Effect.undefined), 50)
      else resume(Effect.undefined)
    }
    check()
    return Effect.sync(() => { clearTimeout(timer); check = () => {} })
  })
  return Effect.forkChild(Effect.withSupervisor(effect, supervisor)).pipe(Effect.flatMap((fiber) =>
    Effect.raceFirst(Fiber.await(fiber).pipe(Effect.map((exit) => exit._tag === "Success")), quiet).pipe(
      Effect.ensuring(Fiber.interrupt(fiber)))))
})

/**
 * Which steps the workflow's own code asks for, and in what order, found by running the code: with one step left
 * open, whatever the code doesn't get to comes after it. So `CI.optional`, `catch` and `if` need no rule of their own.
 * `opens`: a step does another before anything else, but for steps beside it that are `earlier`. `runs` is all it may run.
 */
export const planChecks = <R>(down: ReadonlyArray<FailedCheck>, bodies: Bodies, run: (gate: Gate) => Effect.Effect<boolean | undefined, never, R>): Effect.Effect<PlanChecks, never, R> => Effect.gen(function* () {
  // A check may have started before the last failure, so a later plan never counts on more from it than an earlier one asked.
  let plan = yield* planOnce([], bodies, run, undefined)
  for (let count = 1; count <= down.length; count++) plan = yield* planOnce(down.slice(0, count), bodies, run, new Map(plan.checks.map(({ id, needs = [] }) => [id, new Set(needs)])))
  return plan
})
interface Bodies { readonly opens: (from: string, id: string, earlier: (other: string) => boolean) => boolean; readonly runs: (id: string) => ReadonlySet<string> }
const planOnce = <R>(down: ReadonlyArray<FailedCheck>, bodies: Bodies, run: (gate: Gate) => Effect.Effect<boolean | undefined, never, R>, before: ReadonlyMap<string, ReadonlySet<string>> | undefined): Effect.Effect<PlanChecks, never, R> => Effect.gen(function* () {
  const failed = new Map(down.map((check) => [check.id, check]))
  const evaluate = Effect.fnUntraced(function* (blocked: (id: string) => boolean, also: ReadonlyArray<FailedCheck> = []) {
    const gate: Gate = { blocked, failed: new Map([...failed, ...also.map((check) => [check.id, check] as const)]), reached: new Set(), named: new Set() }
    return { passed: yield* run(gate), reached: gate.reached }
  })
  const whole = yield* evaluate(() => false)
  const ids = [...whole.reached].filter((id) => !failed.has(id)), after = new Map<string, Set<string>>(ids.map((id) => [id, new Set()]))
  for (const id of ids) {
    const { reached } = yield* evaluate((other) => other === id)
    for (const other of ids) if (other !== id && !reached.has(other)) after.get(other)!.add(id)
  }
  // The proof: with only those passed, the code gets there. One it takes a race to reach waits for all it asked for before.
  for (const [index, id] of ids.entries()) {
    const before = after.get(id)!
    if (!(yield* evaluate((other) => !before.has(other))).reached.has(id))
      for (const other of ids.slice(0, index)) before.add(other)
  }
  const recovers = new Map<string, "own" | "any">()
  for (const id of ids) for (const own of [true, false]) {
    const { passed, reached } = yield* evaluate(() => false, [{ id, own }])
    if (!passed && ![...reached].some((other) => other !== id && !failed.has(other) && (!after.has(other) || after.get(other)!.has(id)))) break
    recovers.set(id, own ? "own" : "any")
  }
  // A step that everything after it starts with, and that another check runs, needs no Container of its own.
  // One the code goes on without does: what comes next may not wait for it.
  // That one runs it too when it doesn't get to it, so nothing else may still have to come before.
  const kept = new Set(ids)
  /** Beside `id`, only steps that passed before the code got to `from`, and didn't wait for `id`. */
  const opens = (from: string, id: string) => bodies.opens(from, id, (other) => after.get(from)!.has(other) && !after.get(other)!.has(id))
  const needs = (id: string, also?: string) => {
    const all = [...bodies.runs(id)].filter((other) => after.has(other) && (!kept.has(other) || other === also))
    const found = new Set<string>()
    for (const other of ids) if (all.includes(other) && (!before || before.get(id)?.has(other)) && [...after.get(other)!].every((first) => first === id || after.get(id)!.has(first) || found.has(first))) found.add(other)
    return [...found]
  }
  for (const id of ids) {
    const followers = ids.filter((other) => after.get(other)!.has(id))
    const others = [...kept].filter((other) => other !== id && bodies.runs(other).has(id) && needs(other, id).includes(id))
    if (!recovers.has(id) && others.length && followers.every((other) => opens(other, id) || others.some((first) => after.get(other)!.has(first)))) kept.delete(id)
  }
  const nearest = (id: string) => [...after.get(id)!].filter((other) => kept.has(other)).filter((other, _, all) => !all.some((between) => after.get(between)!.has(other)))
  return { checks: ids.filter((id) => kept.has(id)).map((id) => {
    const needed = needs(id)
    return { id, after: nearest(id), runs: [id, ...bodies.runs(id)], ...(recovers.has(id) ? { recovers: recovers.get(id)! } : {}), ...(needed.length ? { needs: needed } : {}) }
  }),
    asked: [...whole.reached], passes: whole.passed === true }
})
