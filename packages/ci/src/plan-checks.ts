import * as Clock from "effect/Clock"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as Supervisor from "effect/Supervisor"
import { nothing, sameGiven, type Given } from "./step-value.ts"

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
  /** When it fails, the code looks at why (`e.exitCode === 2`), which only the run of that step knew: nothing goes on. */
  readonly looks?: true
  /** Steps the workflow asks for that no other Container runs: this one runs them, and fails when one of them does,
   * even where its own code goes on without them. */
  readonly needs?: ReadonlyArray<string>
  /** Steps it takes text of that only it may get, as they declare a secret. */
  readonly takes?: ReadonlyArray<string>
}
/** A check that failed: itself, or because something it needs did. `stuck`: it crashed, or never ended (cancelled, its
 * machine lost). No code goes on from that as from a failure, so to the code it stays open. */
export interface FailedCheck { readonly id: string; readonly own: boolean; readonly stuck?: true }
/** A step that passed in some check, and what it returned. `sealed`: the text itself, only where it may be known. */
export interface PassedStep { readonly id: string; readonly given: Given; readonly sealed?: string }
export type EndedStep = FailedCheck | PassedStep
const isPassed = (step: EndedStep): step is PassedStep => "given" in step
export interface PlanChecks {
  /** Every step the code asks for, those that need no Container of their own too. */
  readonly asked: ReadonlyArray<string>
  readonly checks: ReadonlyArray<PlanCheck>
  /** The code passes once these checks do, though others failed. */
  readonly passes: boolean
  /** Failed checks the code looked at to decide: then what it asked for may not be what a run would. */
  readonly looked?: ReadonlyArray<string>
  /** Run again, the code asked for other steps, or didn't end: what it asks for can't be told by running it again. */
  readonly varies?: true
  /** What each step the code asks for returned here, where it may return anything: a run may return something else. */
  readonly values: Readonly<Record<string, Given>>
  /** Why the code goes by something no plan can know. */
  readonly unknown?: ReadonlyArray<string>
  /** The code failed after a step whose value only a run knows: with that value it may not. */
  readonly unclear?: string
  /** What the code asks for, in what order, and what it does about a failure: the same in a check's own Container, or the
   * code goes by something the host doesn't see. */
  readonly order: string
}

/** How one evaluation of the workflow ends its steps: `blocked` ones never end, `failed` ones fail, the others pass. */
export interface Gate {
  readonly blocked: (id: string) => boolean
  readonly failed: ReadonlyMap<string, FailedCheck>
  /** What the code gets from a step, instead of what it returned in the plan. */
  readonly given: ReadonlyMap<string, (planned: unknown) => unknown>
  /** What the code asked for, in order. */
  readonly reached: Set<string>
  /** What each returned, before `given`. */
  readonly returned: Map<string, unknown>
  /** The names its own commands took. */
  readonly named: Set<string>
  /** Failures the code looked at, by step: only that a step failed is known here. */
  readonly looked: Set<string>
  /** The code waits for a step that never ends. */
  open: boolean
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
  let slept = 0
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
      const next = gate.open ? undefined : [...sleeps].filter(({ until }) => until < Infinity).sort((a, b) => a.until - b.until)[0]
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
 * `ended`: the steps that failed, or passed with a value. `first`: those the workflow asked for when it was planned, with those values.
 * `opens`: a step does another before anything else, but for steps beside it that are `earlier`. `runs` is all it may run.
 */
export const planChecks = <R>(ended: ReadonlyArray<EndedStep>, first: ReadonlyArray<string>, bodies: Bodies, run: (gate: Gate) => Effect.Effect<boolean | undefined, never, R>): Effect.Effect<PlanChecks, never, R> => Effect.gen(function* () {
  // A check may have started before the last one ended, so a later plan never counts on more from it than an earlier one asked.
  const deadline = Date.now() + 10_000
  let plan = yield* planOnce([], bodies, run, undefined, deadline)
  const covered = () => plan.asked.every((id) => plan.checks.some(({ runs }) => runs.includes(id)))
  if (plan.varies || !covered()) return { ...plan, varies: true }
  for (const [index, step] of ended.entries()) {
    // The plan already goes by that value.
    if (isPassed(step) && step.given.kind !== "hidden" && sameGiven(step.given, plan.values[step.id] ?? nothing)) continue
    plan = yield* planOnce(ended.slice(0, index + 1), bodies, run, new Map(plan.checks.map(({ id, needs = [] }) => [id, new Set(needs)])), deadline)
    if (plan.varies || (ended.slice(0, index + 1).every(isPassed) && !covered())) return { ...plan, varies: true }
  }
  // Whatever the reason: each step the plan itself asked for is run by a check, or there are no checks.
  let asked = plan.asked
  if (ended.some((step) => !isPassed(step))) {
    const gate = gateOf({ given: givenBy(ended, bodies), deadline })
    yield* run(gate)
    asked = [...gate.reached]
  }
  return same(asked, first) ? plan : { ...plan, varies: true }
})
const givenBy = (ended: ReadonlyArray<EndedStep>, bodies: Bodies) => new Map(ended.filter(isPassed).map((step) => [step.id, bodies.given(step)] as const))
const gateOf = (gate: Pick<Gate, "deadline"> & Partial<Gate>): Gate => ({ blocked: () => false, failed: new Map(), given: new Map(), reached: new Set(), returned: new Map(), named: new Set(), looked: new Set(), open: false, gaveUp: false, over: false, ...gate })
/** The same text for the same things, short enough to send. */
const shortened = (text: string): string => {
  let one = 0xdeadbeef, two = 0x41c6ce57
  for (let at = 0; at < text.length; at++) { const code = text.charCodeAt(at); one = Math.imul(one ^ code, 2654435761); two = Math.imul(two ^ code, 1597334677) }
  return `${text.length}-${(one >>> 0).toString(16)}${(two >>> 0).toString(16)}`
}
const same = (some: ReadonlyArray<string>, others: ReadonlyArray<string>) => some.length === others.length && some.every((id) => others.includes(id))
const passedAs = (ended: ReadonlyArray<EndedStep>, id: string): Given | undefined => ended.filter(isPassed).find((step) => step.id === id)?.given
export interface Bodies {
  /** What the code gets for a step that passed. */
  readonly given: (step: PassedStep) => (planned: unknown) => unknown
  /** What a step returned here, when it may return anything. */
  readonly value: (id: string, returned: unknown) => Given | undefined
  /** The workflow's code, or another step, may go by what it returns. */
  readonly used: (id: string) => boolean
  /** The steps with secrets whose text a step takes. */
  readonly takes: (id: string) => ReadonlyArray<string>
  /** Those that ask a person, and the steps whose values what they approve goes by. */
  readonly asks: (id: string) => boolean
  readonly goesBy: (id: string, value: string) => boolean
  readonly opens: (from: string, id: string, earlier: (other: string) => boolean) => boolean
  readonly runs: (id: string) => ReadonlySet<string>
}
const planOnce = <R>(ended: ReadonlyArray<EndedStep>, bodies: Bodies, run: (gate: Gate) => Effect.Effect<boolean | undefined, never, R>, before: ReadonlyMap<string, ReadonlySet<string>> | undefined, deadline: number): Effect.Effect<PlanChecks, never, R> => Effect.gen(function* () {
  const down = ended.filter((step): step is FailedCheck => !isPassed(step)), given = givenBy(ended, bodies)
  const failed = new Map(down.flatMap((check) => check.stuck ? [] : [[check.id, check] as const])), stuck = new Set(down.flatMap((check) => check.stuck ? [check.id] : []))
  const looked = new Set<string>()
  let gaveUp = false
  const evaluate = Effect.fnUntraced(function* (blocked: (id: string) => boolean, also: ReadonlyArray<FailedCheck> = []) {
    const gate = gateOf({ blocked: (id) => stuck.has(id) || blocked(id), failed: new Map([...failed, ...also.map((check) => [check.id, check] as const)]), given, deadline, gaveUp })
    const passed = gaveUp ? undefined : yield* run(gate)
    gaveUp ||= gate.gaveUp
    if (!also.length) for (const id of gate.looked) looked.add(id)
    return { passed, reached: gate.reached, returned: gate.returned, looked: gate.looked.size > 0 }
  })
  const whole = yield* evaluate(() => false)
  const ids = [...whole.reached].filter((id) => !failed.has(id) && !stuck.has(id)), after = new Map<string, Set<string>>(ids.map((id) => [id, new Set()]))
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
  const recovers = new Map<string, "own" | "any">(), looks = new Set<string>(), twice: Array<readonly [reached: ReadonlySet<string>, also: ReadonlyArray<FailedCheck>]> = [[whole.reached, []]]
  for (const id of ids) for (const own of [true, false]) {
    const { passed, reached, ...saw } = yield* evaluate(() => false, [{ id, own }])
    twice.push([reached, [{ id, own }]])
    if (saw.looked) { looks.add(id); break }
    if (!passed && ![...reached].some((other) => other !== id && !failed.has(other) && !stuck.has(other) && (!after.has(other) || after.get(other)!.has(id)))) break
    recovers.set(id, own ? "own" : "any")
  }
  // Whatever the reason, one that waits for itself would never start.
  const loops = (id: string, from = id, seen = new Set<string>()): boolean => [...after.get(from) ?? []].some((other) => other === id || (!seen.has(other) && !!seen.add(other) && loops(id, other, seen)))
  // Something the code keeps between runs (a value at the top of ci.ts) would hide steps from every run but the first: so each
  // way it may end is tried again, and has to ask for the same.
  let varies = whole.passed === undefined && !stuck.size
  for (const [reached, also] of twice) varies ||= !same([...reached], [...(yield* evaluate(() => false, also)).reached])
  const values = Object.fromEntries([...whole.reached].flatMap((id) => { const value = passedAs(ended, id) ?? bodies.value(id, whole.returned.get(id)); return value ? [[id, value]] : [] }))
  if (gaveUp || varies || ids.some((id) => loops(id))) return { checks: [], asked: [...whole.reached], passes: false, varies: true, values, order: "" }
  const order = shortened(JSON.stringify([[...whole.reached].sort(), [...ids].sort().map((id) => [id, [...after.get(id)!].sort(), recovers.get(id), looks.has(id)]), whole.passed === true]))
  // A person says yes to what comes next as it is then: whatever that goes by comes first.
  for (const asking of ids) if (bodies.asks(asking)) for (const value of ids) {
    if (value === asking || after.get(value)!.has(asking) || after.get(asking)!.has(value)) continue
    if (ids.some((next) => after.get(next)!.has(asking) && after.get(next)!.has(value) && bodies.goesBy(next, value))) for (const first of [value, ...after.get(value)!]) after.get(asking)!.add(first)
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
    if (!before?.has(id) && !bodies.used(id) && !recovers.has(id) && !looks.has(id) && others.length && followers.every((other) => opens(other, id) || others.some((first) => after.get(other)!.has(first)))) kept.delete(id)
  }
  const nearest = (id: string) => [...after.get(id)!].filter((other) => kept.has(other)).filter((other, _, all) => !all.some((between) => after.get(between)!.has(other)))
  return { checks: ids.filter((id) => kept.has(id)).map((id) => {
    const needed = needs(id), takes = bodies.takes(id)
    return { id, after: nearest(id), runs: [id, ...bodies.runs(id)], ...(recovers.has(id) ? { recovers: recovers.get(id)! } : {}), ...(looks.has(id) ? { looks: true as const } : {}), ...(needed.length ? { needs: needed } : {}), ...(takes.length ? { takes } : {}) }
  }),
    asked: [...whole.reached], passes: whole.passed === true, values, order, ...(looked.size ? { looked: [...looked] } : {}) }
})
