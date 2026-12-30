import * as Clock from "effect/Clock"
import * as Duration from "effect/Duration"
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
  /** It goes on, and fails all the same (`Effect.tapError`): the check is no optional one. */
  readonly fails?: true
  /** When it fails, the code looks at why (`e.exitCode === 2`), which only the run of that step knew: nothing goes on. */
  readonly looks?: true
  /** Steps the workflow asks for that no other Container runs: this one runs them, and fails when one of them does,
   * even where its own code goes on without them. */
  readonly needs?: ReadonlyArray<string>
  /** `CI.always` steps it does first, whose answer is all they give it: each is a check of its own, `answers`, before this one. */
  readonly asks?: ReadonlyArray<string>
  /** It is one of those. */
  readonly answers?: true
  /** The step it asks for before it does anything else but install: a host may bring what that step's last pass wrote. */
  readonly opens?: string
}
/** A check that failed: itself, or because something it needs did. `stuck`: it crashed, or never ended (cancelled, its
 * machine lost). No code goes on from that as from a failure, so to the code it stays open. */
export interface FailedCheck { readonly id: string; readonly own: boolean; readonly stuck?: true }
export interface PlanChecks {
  /** Every step the code asks for, those that need no Container of their own too. */
  readonly asked: ReadonlyArray<string>
  readonly checks: ReadonlyArray<PlanCheck>
  /** Steps the code gives up on after a time. On a host each is a check of its own, and the code isn't there to stop it. */
  readonly limited?: ReadonlyArray<string>
  /** The code passes once these checks do, though others failed. */
  readonly passes: boolean
  /** Failed checks the code looked at to decide: then what it asked for may not be what a run would. */
  readonly looked?: ReadonlyArray<string>
  /** Run again, the code asked for other steps, or didn't end: what it asks for can't be told by running it again. */
  readonly varies?: true
}

/** How one evaluation of the workflow ends its steps: `blocked` ones never end, `failed` ones fail, the others pass. */
export interface Gate {
  readonly blocked: (id: string) => boolean
  readonly failed: ReadonlyMap<string, FailedCheck>
  /** What the code asked for, in order. */
  readonly reached: Set<string>
  /** The names its own commands took. */
  readonly named: Set<string>
  /** Failures the code looked at, by step: only that a step failed is known here. */
  readonly looked: Set<string>
  /** The code waits for a step that never ends. */
  open: boolean
  /** Beside a step that never ended, the code slept: maybe its time limit. */
  slept: boolean
  /** Time passes though a step is open, to see which steps `limited` ends: those the code stopped waiting for. */
  readonly passes: boolean
  readonly limited: Set<string>
  /** Until when it runs. After that, nothing can be told of this workflow (`gaveUp`). */
  readonly deadline: number
  gaveUp: boolean
  /** The code went as far as it gets. What a finalizer asks for once it's interrupted doesn't count. */
  over: boolean
}
/** The error a failed check gives the workflow while the host asks what comes next. */
export class CheckFailed extends Error {
  readonly _tag = "CheckFailed"
  readonly check: FailedCheck
  constructor(check: FailedCheck) { super(`${check.id} failed`); this.check = check }
}

const unseen = new WeakMap<object, { readonly error: Error; readonly look: () => void }>()
/** `error`, saying so when the workflow's code looks at anything in it. Passing it on, or going on without it, isn't looking. */
const watched = <E extends Error>(error: E, look: () => void): E => {
  const traps = ["get", "has", "ownKeys", "getPrototypeOf", "getOwnPropertyDescriptor", "set", "defineProperty", "deleteProperty", "isExtensible"] as const
  const proxy = new Proxy(error, Object.fromEntries(traps.map((trap) => [trap, (...args: ReadonlyArray<unknown>) => { look(); return (Reflect[trap] as (...args: ReadonlyArray<unknown>) => unknown)(...args) }])))
  unseen.set(proxy, { error, look })
  return proxy
}
export const checkFailed = (gate: Gate, id: string) => watched(new CheckFailed(gate.failed.get(id)!), () => { gate.looked.add(id) })
/** A failure the workflow's code was given while the host asks what comes next, without looking at it for the code. */
export const unlooked = (error: unknown): Error | undefined => unseen.get(error as object)?.error
/** Several failures as one: looking at it looks at each. */
export const failedAsOne = (errors: ReadonlyArray<unknown>, together: (errors: ReadonlyArray<unknown>) => AggregateError): AggregateError => {
  const looks = errors.flatMap((error) => unseen.get(error as object)?.look ?? [])
  return looks.length ? watched(together(errors.map((error) => unlooked(error) ?? error)), () => { for (const look of looks) look() }) : together(errors)
}

const nanos = (millis: number) => BigInt(Math.round(millis * 1_000_000))
/** After every task already waiting for its turn, Effect's own too. */
const nextTurn = (task: () => void): () => void => {
  if (typeof setImmediate !== "function") { const timer = setTimeout(task, 0); return () => clearTimeout(timer) }
  const turn = setImmediate(task)
  return () => clearImmediate(turn)
}

/** Runs `effect` until it ends (whether it passed), or until every fiber in it waits for something in it (undefined). */
export const settled = <A, E, R>(effect: Effect.Effect<A, E, R>, gate: Gate): Effect.Effect<boolean | undefined, never, R> => Effect.suspend(() => {
  const live = new Map<Fiber.Fiber<unknown, unknown>, "runs" | "waits" | "outside">()
  let check = () => {}
  const set = (fiber: Fiber.Fiber<unknown, unknown>, state: "runs" | "waits" | "outside") => { live.set(fiber, state); check() }
  const supervisor: Supervisor.Supervisor = {
    onStart: (fiber) => set(fiber, "runs"),
    onEnd: (fiber) => { live.delete(fiber); check() },
    // A promise isn't an Effect primitive: it goes on by itself, whatever step is open.
    onBlock: (fiber, blockedOn) => set(fiber, blockedOn === undefined ? "outside" : "waits"),
    onUnblock: (fiber) => set(fiber, "runs"),
  }
  /** Sleeps that go on, the shortest first, once nothing else does: time passes only while no step is open. One beside an
   * open step may be its timeout, so it stays open too, and what comes after it waits for more, never for less. */
  const sleeps = new Set<{ readonly until: number; readonly wake: () => void }>()
  let slept = 0, woken = 0
  const clock = (real: Clock.Clock): Clock.Clock => ({
    currentTimeMillisUnsafe: () => real.currentTimeMillisUnsafe() + slept, currentTimeMillis: Effect.map(real.currentTimeMillis, (now) => now + slept),
    currentTimeNanosUnsafe: () => real.currentTimeNanosUnsafe() + nanos(slept), currentTimeNanos: Effect.map(real.currentTimeNanos, (now) => now + nanos(slept)),
    monotonicTimeNanosUnsafe: () => real.monotonicTimeNanosUnsafe() + nanos(slept), monotonicTimeNanos: Effect.map(real.monotonicTimeNanos, (now) => now + nanos(slept)),
    sleep: (duration) => Duration.toMillis(duration) <= 0 ? Effect.yieldNow : Effect.callback<void>((resume) => {
      const sleep = { until: slept + Duration.toMillis(duration), wake: () => resume(Effect.void) }
      sleeps.add(sleep)
      return Effect.sync(() => { sleeps.delete(sleep) })
    }, { blockedOn: sleeps }),
  })
  const quiet = Effect.callback<undefined>((resume) => {
    let cancel = () => {}
    const quiet = () => {
      const first = [...sleeps].filter(({ until }) => until < Infinity).sort((a, b) => a.until - b.until)[0]
      if (gate.open && first) gate.slept = true
      // A loop that sleeps never ends.
      const next = gate.open && (!gate.passes || ++woken > 1000) ? undefined : first
      if (!next) return resume(Effect.undefined)
      sleeps.delete(next)
      slept = Math.max(slept, next.until)
      next.wake()
    }
    check = () => {
      cancel()
      cancel = () => {}
      const states = [...live.values()]
      // A fiber that ended is gone just before the one that waits for it goes on: first whatever Effect has scheduled.
      if (states.length && states.every((state) => state === "waits")) cancel = nextTurn(quiet)
    }
    check()
    return Effect.sync(() => { cancel(); check = () => {} })
  })
  // A promise that takes too long, or code that never ends (`retry` with no limit).
  const late = Effect.sleep(Math.max(0, gate.deadline - Date.now())).pipe(Effect.andThen(Effect.sync(() => { gate.gaveUp = true; return undefined })))
  return Clock.clockWith((real) => Effect.forkDetach(Effect.withSupervisor(effect.pipe(Effect.provideService(Clock.Clock, clock(real))), supervisor))).pipe(Effect.flatMap((fiber) =>
    Effect.raceFirst(Fiber.await(fiber).pipe(Effect.map((exit) => exit._tag === "Success")), Effect.raceFirst(quiet, late)).pipe(
      // Not waited for: a finalizer may wait for a step that never ends here.
      Effect.ensuring(Effect.sync(() => { gate.over = true; fiber.interruptUnsafe() })))))
})

/**
 * Which steps the workflow's own code asks for, and in what order, found by running the code: with one step left
 * open, whatever the code doesn't get to comes after it. So `CI.optional`, `catch` and `if` need no rule of their own.
 * `first`: those the workflow asked for when it was planned.
 * `opens`: a step does another before anything else, but for steps beside it that are `earlier`. `runs` is all it may run.
 */
export const planChecks = <R>(down: ReadonlyArray<FailedCheck>, first: ReadonlyArray<string>, bodies: Bodies, run: (gate: Gate) => Effect.Effect<boolean | undefined, never, R>): Effect.Effect<PlanChecks, never, R> => Effect.gen(function* () {
  // A check may have started before the last failure, so a later plan never counts on more from it than an earlier one asked.
  const deadline = Date.now() + 10_000
  let plan = yield* planOnce([], bodies, run, undefined, [], deadline)
  // Whatever the reason: each step the plan itself asked for is run by a check, or there are no checks.
  if (plan.varies || !same(plan.asked, first) || !first.every((id) => plan.checks.some(({ runs }) => runs.includes(id)))) return { ...plan, varies: true }
  for (let count = 1; count <= down.length && !plan.varies; count++) plan = yield* planOnce(down.slice(0, count), bodies, run, new Map(plan.checks.map(({ id, needs = [] }) => [id, new Set(needs)])), plan.checks.flatMap((check) => check.fails ? [check.id] : []), deadline)
  return plan
})
const same = (some: ReadonlyArray<string>, others: ReadonlyArray<string>) => some.length === others.length && some.every((id) => others.includes(id))
interface Bodies { readonly opens: (from: string, id: string, earlier: (other: string) => boolean) => boolean; readonly runs: (id: string) => ReadonlySet<string> }
const planOnce = <R>(down: ReadonlyArray<FailedCheck>, bodies: Bodies, run: (gate: Gate) => Effect.Effect<boolean | undefined, never, R>, before: ReadonlyMap<string, ReadonlySet<string>> | undefined, failsBefore: ReadonlyArray<string>, deadline: number): Effect.Effect<PlanChecks, never, R> => Effect.gen(function* () {
  const failed = new Map(down.flatMap((check) => check.stuck ? [] : [[check.id, check] as const])), stuck = new Set(down.flatMap((check) => check.stuck ? [check.id] : []))
  const looked = new Set<string>()
  let gaveUp = false
  const limits = new Set<string>()
  const evaluate: (blocked: (id: string) => boolean, also?: ReadonlyArray<FailedCheck>, passes?: boolean) => Effect.Effect<{ readonly passed: boolean | undefined; readonly reached: Set<string>; readonly looked: boolean; readonly slept: boolean }, never, R> = Effect.fnUntraced(function* (blocked, also = [], passes = false) {
    const gate: Gate = { blocked: (id) => stuck.has(id) || blocked(id), failed: new Map([...failed, ...also.map((check) => [check.id, check] as const)]), reached: new Set(), named: new Set(), looked: new Set(), open: false, slept: false, passes, limited: limits, deadline, gaveUp, over: false }
    const passed = gaveUp ? undefined : yield* run(gate)
    gaveUp ||= gate.gaveUp
    if (!also.length) for (const id of gate.looked) looked.add(id)
    return { passed, reached: gate.reached, looked: gate.looked.size > 0, slept: gate.slept }
  })
  const whole = yield* evaluate(() => false)
  const ids = [...whole.reached].filter((id) => !failed.has(id) && !stuck.has(id)), after = new Map<string, Set<string>>(ids.map((id) => [id, new Set()]))
  for (const id of ids) {
    const { reached, slept } = yield* evaluate((other) => other === id)
    // Only where the code passes by itself: one that fails interrupts what is beside it too, which is no time limit.
    if (slept && whole.passed && !failed.size) yield* evaluate((other) => other === id, [], true)
    for (const other of ids) if (other !== id && !reached.has(other)) after.get(other)!.add(id)
  }
  // The proof: with only those passed, the code gets there. One it takes a race to reach waits for all it asked for before.
  for (const [index, id] of ids.entries()) {
    const before = after.get(id)!
    if (!(yield* evaluate((other) => !before.has(other))).reached.has(id))
      for (const other of ids.slice(0, index)) before.add(other)
  }
  const recovers = new Map<string, "own" | "any">(), fails = new Set(failsBefore), looks = new Set<string>(), twice: Array<readonly [reached: ReadonlySet<string>, also: ReadonlyArray<FailedCheck>]> = [[whole.reached, []]]
  for (const id of ids) for (const own of [true, false]) {
    const { passed, reached, ...saw } = yield* evaluate(() => false, [{ id, own }])
    twice.push([reached, [{ id, own }]])
    if (saw.looked) { looks.add(id); break }
    if (!passed && ![...reached].some((other) => other !== id && !failed.has(other) && !stuck.has(other) && (!after.has(other) || after.get(other)!.has(id)))) break
    recovers.set(id, own ? "own" : "any")
    // Beside another failure the code fails anyway: then what it said before that one counts.
    if (own && !passed && whole.passed) fails.add(id)
  }
  // Whatever the reason, one that waits for itself would never start.
  const loops = (id: string, from = id, seen = new Set<string>()): boolean => [...after.get(from) ?? []].some((other) => other === id || (!seen.has(other) && !!seen.add(other) && loops(id, other, seen)))
  // Something the code keeps between runs (a value at the top of ci.ts) would hide steps from every run but the first: so each
  // way it may end is tried again, and has to ask for the same.
  let varies = whole.passed === undefined && !stuck.size
  for (const [reached, also] of twice) varies ||= !same([...reached], [...(yield* evaluate(() => false, also)).reached])
  if (gaveUp || varies || ids.some((id) => loops(id))) return { checks: [], asked: [...whole.reached], ...(limits.size ? { limited: [...limits] } : {}), passes: false, varies: true }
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
    if (!recovers.has(id) && !looks.has(id) && others.length && followers.every((other) => opens(other, id) || others.some((first) => after.get(other)!.has(first)))) kept.delete(id)
  }
  const nearest = (id: string) => [...after.get(id)!].filter((other) => kept.has(other)).filter((other, _, all) => !all.some((between) => after.get(between)!.has(other)))
  return { checks: ids.filter((id) => kept.has(id)).map((id) => {
    const needed = needs(id)
    return { id, after: nearest(id), runs: [id, ...bodies.runs(id)], ...(recovers.has(id) ? { recovers: recovers.get(id)! } : {}), ...(fails.has(id) ? { fails: true as const } : {}), ...(looks.has(id) ? { looks: true as const } : {}), ...(needed.length ? { needs: needed } : {}) }
  }),
    asked: [...whole.reached], ...(limits.size ? { limited: [...limits] } : {}), passes: whole.passed === true, ...(looked.size ? { looked: [...looked] } : {}) }
})

/** `plan` with each of `questions` as a check of its own, before the checks that ask it first. */
export const withQuestions = (plan: PlanChecks, questions: ReadonlyArray<string>, first: (check: string, id: string) => boolean): PlanChecks => {
  const waits = (from: string, id: string, seen = new Set<string>()): boolean => from === id || (!seen.has(from) && !!seen.add(from) &&
    (plan.checks.find((check) => check.id === from)?.after ?? []).some((other) => waits(other, id, seen)))
  // One the workflow asks for only after the check stays a step of it.
  const checks = plan.checks.map((check) => {
    const asks = questions.filter((id) => id !== check.id && check.runs.includes(id) && first(check.id, id) && !waits(id, check.id))
    return asks.length ? { ...check, asks, after: [...new Set([...check.after, ...asks])] } : check
  })
  const asked = questions.filter((id) => checks.some(({ asks }) => asks?.includes(id)))
  return { ...plan, asked: [...new Set([...plan.asked, ...asked])], checks: [...asked.flatMap((id) => checks.some((check) => check.id === id) ? [] : [{ id, after: [], runs: [id], answers: true as const }]),
    ...checks.map((check) => asked.includes(check.id) ? { ...check, answers: true as const } : check)] }
}
