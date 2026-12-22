/**
 * This oracle owns the order of a workflow's actions: what `yield*` and
 * `Effect.all` promise about when an action may start, checked on the plan that
 * `effect-ci plan` shows and on the handlers a real run starts. It owns the
 * demand tracking in src/demand-order.ts and `runStep` in src/index.ts, and,
 * for the duplicate-id law, `registerDefinition` and `executionMode`.
 *
 * ```ts
 * yield* lint(); yield* deploy()                                // → deploy after lint; lint fails → deploy never runs
 * yield* Effect.all([lint(), build()], { concurrency: "unbounded" }) // → lint and build start together, no edge between them
 * yield* Effect.all([lint(), build()], …); yield* deploy()      // → deploy after lint and build
 * action("deploy", function* () { yield* build(); … })          // → deploy depends on build; build runs once
 * CI.all([lint(), build()])                                    // → siblings, like Effect.all; lint fails → build still finishes
 * CI.all([lint(), build()], { failFast: true })               // → lint fails → build may be interrupted
 * action("lint", …) twice, both yielded                           // → plan fails, and the run before the second starts
 * ```
 *
 * Why does `yield* lint(); yield* deploy()` need an edge in the plan, when
 * neither action names the other? Because a scheduler that reads only the plan
 * (a runner that fans out, or a run that starts actions early) would start
 * deploy beside lint, and deploy would ship code whose lint failed.
 *
 * Three parts decide the order. The sequence: each workflow body, and each
 * action's definition, yields its items one after another, and an item starts
 * only after every earlier item of its own sequence completed. The fork: a
 * branch of `Effect.all` with concurrency starts from what its sequence had
 * completed before the `Effect.all`, and knows nothing of its sibling branches;
 * the item after the `Effect.all` follows every branch. The definition: what an
 * action's definition yields is its dependency, a sequence of its own that
 * starts empty, and an action yielded twice runs once.
 *
 * For every program of sequences, `Effect.all` branches and definitions:
 * sequential yields are ordered (the plan orders every later item after every
 * earlier one, and a run starts an action only after each action ordered before
 * it succeeded, so one that follows a failure never runs); `Effect.all`
 * branches are siblings (the plan orders nothing that the sequences do not, and
 * a run starts sibling branches together); definitions stay dependencies (the
 * plan's dependencies are exactly what each definition yields, and each action
 * runs at most once, every one exactly once when nothing fails); and the plan a
 * run records is the plan `effect-ci plan` shows. The authority is the decision
 * by Eric Clemmons (GitHub ericclemmons), 2026-12-10, that sequential `yield*`
 * means ordered and `Effect.all` is the parallel primitive.
 *
 * The model walks the program with a frontier per sequence and predicts each
 * action's dependencies and predecessors, then their transitive order. Order is
 * compared as reachability, not edge lists, so the plan may leave out an edge
 * that another path implies. The driver builds real actions from the program,
 * reads the plan of a plan-mode run, and runs it with handlers that log when
 * they start and finish and yield to the scheduler in between.
 *
 * Limits: an action is first demanded from one place. It may be yielded again
 * later in the same sequence, and the shared prerequisite is the first item of
 * each definition that yields it, because a program that first demands one
 * action from two concurrent places with different predecessors has no single
 * order. Effect.all runs in its default mode, with unbounded concurrency or two
 * at a time, or as `CI.all` with every branch at once, one at a time, or
 * failFast. Approvals,
 * `CI.when` and rollbacks are not generated.
 *
 * Duplicate ids (approved by Eric Clemmons, 2026-12-11): the id keys caches,
 * check reuse, durable steps and reruns, so for every workflow in which two
 * different steps share an id, planning fails with `Duplicate CI step id`
 * and a run fails with it before the second step starts; a run that another
 * failure stops first reports that failure. Plan mode never runs a command (a
 * handler side effect behind the `CI.executionMode` check).
 */
import { differs, oracleProperty, pass, type Observation, type Verdict } from "@tanstack/oracles"
import * as fc from "fast-check"
import * as Data from "effect/Data"
import type * as EffectModule from "effect/Effect"
import type * as CI from "./index.ts"

const loadCI = (): Promise<typeof CI> => import("./index.ts")
const loadEffect = () => import("effect/Effect")
const AUTHORITY = "Decision by Eric Clemmons (GitHub ericclemmons), 2026-12-10: sequential `yield*` in a workflow body or an action definition means ordered (b does not start until a completes, and never runs if a fails; the plan shows the `after` edge); `Effect.all` with concurrency runs its branches concurrently as siblings with no edge between them, and what follows it is ordered after all of them; what an action definition yields stays a dependency edge and shared prerequisites run once; the plan text, JSON and mermaid expose this structure. packages/ci/WORKFLOW.md § Concurrency."
const LIMITS = "Each action is first demanded from one place; it may be yielded again later in the same sequence, and the shared prerequisite `checkout` is the first item of every definition that yields it. Effect.all runs in its default mode with unbounded concurrency or two at a time; CI.all runs all branches at once, one at a time, or with failFast. Approvals, CI.when, CI.optional and rollbacks are not generated."

// ---------------------------------------------------------------------------
// History: a workflow body of items. An item yields one action (whose
// definition is a sequence of its own, optionally starting with the shared
// `checkout`) or runs an `Effect.all` of sequences.

// `unbounded` and `2` are Effect.forEach, which interrupts the other branches at the
// first failure. `CI.all` runs every branch at once and lets each finish; `CI.all one at a
// time` is `CI.all` with `concurrency: 1`; `CI.all failFast` interrupts like Effect.forEach.
type Concurrency = "unbounded" | 2 | "CI.all" | "CI.all one at a time" | "CI.all failFast"
// Branches that keep running when a sibling fails.
const settles = (concurrency: Concurrency) => concurrency === "CI.all" || concurrency === "CI.all one at a time"
const limit = (concurrency: Concurrency) => concurrency === 2 ? 2 : concurrency === "CI.all one at a time" ? 1 : undefined
// Where a second, different action with the first action's id is yielded.
type Duplicate = "none" | "start" | "end" | "definition" | "branch"
type Item =
  // A timed action has a step timeout: its body runs in a fiber of its own.
  | { readonly tag: "act"; readonly fails: boolean; readonly shared: boolean; readonly timed: boolean; readonly prereqs: ReadonlyArray<Item> }
  | { readonly tag: "all"; readonly concurrency: Concurrency; readonly branches: ReadonlyArray<ReadonlyArray<Item>> }
  // Yields the sequence's first earlier action again: a read of its memoized result.
  | { readonly tag: "again" }
interface OrderHistory { readonly body: ReadonlyArray<Item>; readonly checkoutFails: boolean; readonly duplicate: Duplicate }

const fails = fc.constantFrom(false, false, false, false, true)
const timed = fc.constantFrom(false, false, false, true)
const tree = fc.letrec<{ item: Item; seq: ReadonlyArray<Item> }>((tie) => ({
  item: fc.oneof({ maxDepth: 3, depthIdentifier: "order" },
    fc.record({ tag: fc.constant("act" as const), fails, shared: fc.boolean(), timed, prereqs: fc.constant([]) }),
    fc.record({ tag: fc.constant("act" as const), fails, shared: fc.boolean(), timed, prereqs: fc.array(tie("item"), { maxLength: 2 }) }),
    fc.record({ tag: fc.constant("all" as const), concurrency: fc.constantFrom<Concurrency>("unbounded", "CI.all", 2, "CI.all one at a time", "CI.all failFast"),
      branches: fc.array(tie("seq"), { minLength: 2, maxLength: 3 }) }),
    fc.record({ tag: fc.constant("again" as const) })),
  seq: fc.array(tie("item"), { minLength: 1, maxLength: 3 }),
}))
const checkoutFails = fc.constantFrom(false, false, false, true)
const orderHistory: fc.Arbitrary<OrderHistory> = fc.record({ body: tree.seq, checkoutFails, duplicate: fc.constant("none" as const) })
const duplicateHistory: fc.Arbitrary<OrderHistory> = fc.record({ body: tree.seq, checkoutFails,
  duplicate: fc.constantFrom<Duplicate>("none", "start", "end", "definition", "branch") })

// The plan names each action: `a1`, `a2`… in program order, and `checkout`.
type Node =
  // A twin is a different action that reuses another action's id.
  | { readonly tag: "act"; readonly id: string; readonly fails: boolean; readonly prereqs: ReadonlyArray<Node>; readonly twin?: true; readonly timed?: true }
  | { readonly tag: "all"; readonly concurrency: Concurrency; readonly branches: ReadonlyArray<ReadonlyArray<Node>> }
interface Program { readonly body: ReadonlyArray<Node>; readonly checkoutFails: boolean; readonly duplicate: Duplicate }
const CHECKOUT = "checkout"

const resolve = (h: OrderHistory): Program => {
  let next = 0
  // `again` repeats the sequence's first earlier action, and is dropped where there is none.
  const sequence = (items: ReadonlyArray<Item>): ReadonlyArray<Node> => items.reduce<ReadonlyArray<Node>>((nodes, item) => {
    if (item.tag !== "again") return [...nodes, node(item)]
    const earlier = nodes.find(earlier => earlier.tag === "act")
    return earlier ? [...nodes, earlier] : nodes
  }, [])
  const node = (item: Exclude<Item, { tag: "again" }>): Node => {
    if (item.tag === "all") return { tag: "all", concurrency: item.concurrency, branches: item.branches.map(sequence) }
    const id = `a${++next}`
    const prereqs = sequence(item.prereqs)
    return { tag: "act", id, fails: item.fails, ...(item.timed ? { timed: true as const } : {}),
      prereqs: item.shared ? [{ tag: "act", id: CHECKOUT, fails: h.checkoutFails, prereqs: [] }, ...prereqs] : prereqs }
  }
  const body = sequence(h.body)
  // A twin needs a first action to share its id with.
  if (h.duplicate === "none" || next === 0) return { body, checkoutFails: h.checkoutFails, duplicate: "none" }
  const twin: Node = { tag: "act", id: "a1", fails: false, prereqs: [], twin: true }
  const branch = body.findIndex(node => node.tag === "all")
  const at: Duplicate = h.duplicate === "branch" && branch < 0 ? "end" : h.duplicate
  const placed = at === "start" ? [twin, ...body]
    : at === "definition" ? [...body, { tag: "act", id: `a${++next}`, fails: false, prereqs: [twin] } satisfies Node]
      : at === "branch"
        ? body.map((node, i) => i === branch && node.tag === "all"
          ? { ...node, branches: [[...node.branches[0]!, twin], ...node.branches.slice(1)] } : node)
        : [...body, twin]
  return { body: placed, checkoutFails: h.checkoutFails, duplicate: at }
}

// ---------------------------------------------------------------------------
// Model: the order a user reads from the program, with no reference to how
// production tracks it.

interface Expected {
  /** Each action's dependencies: what its definition yields. */
  readonly dependencies: Record<string, ReadonlyArray<string>>
  /** Every `p<x`: p must complete before x starts (dependencies and sequences, transitively). */
  readonly order: ReadonlyArray<string>
  /** Pairs of sibling branches' first actions that start together. */
  readonly together: ReadonlyArray<readonly [string, string]>
  readonly failing: ReadonlyArray<string>
  /** Actions that start even when another action fails: no failure before them, and only CI.all around them. */
  readonly settled: ReadonlyArray<string>
  readonly structure: ReadonlyArray<string>
}

const model = (program: Program): Expected => {
  const dependencies = new Map<string, Set<string>>(), predecessors = new Map<string, Set<string>>()
  const failing = new Set<string>(), together: Array<readonly [string, string]> = [], structure = new Set<string>()
  // Actions with an Effect.forEach or `CI.all failFast` around them, where a sibling's failure may interrupt them.
  const interruptible = new Set<string>()
  // What must have succeeded before an action is even demanded: its predecessors, and its demander's.
  const gates = new Map<string, ReadonlySet<string>>()
  // A sequence: each item starts after what the items before it completed.
  const sequence = (items: ReadonlyArray<Node>, entry: ReadonlySet<string>, owner: string | undefined, guarded: boolean): ReadonlySet<string> =>
    items.reduce((frontier, item, index) => {
      if (index > 0) structure.add(items[index - 1]!.tag === "all" ? "after an all" : "sequential pair")
      return step(item, frontier, owner, guarded)
    }, entry)
  const step = (item: Node, frontier: ReadonlySet<string>, owner: string | undefined, guarded: boolean): ReadonlySet<string> => {
    if (item.tag === "all") {
      structure.add(owner ? "all in a definition" : "all")
      if (frontier.size) structure.add("all after an action")
      const inner = guarded || !settles(item.concurrency)
      // Each branch forks from the same frontier; the item after follows every branch.
      const ends = item.branches.map(branch => sequence(branch, frontier, owner, inner))
      if (item.concurrency === "CI.all") structure.add("CI.all")
      if (item.concurrency === "CI.all one at a time") structure.add("CI.all one at a time")
      if (item.concurrency === "CI.all failFast") structure.add("CI.all failFast")
      const bound = limit(item.concurrency)
      if (bound !== undefined && item.branches.length > bound) structure.add("bounded concurrency")
      // Only the branches that fit the concurrency start together.
      const leaves = item.branches.slice(0, bound === 1 ? 0 : bound).map(([first]) => first)
        .filter((first): first is Extract<Node, { tag: "act" }> => first?.tag === "act" && first.prereqs.length === 0)
      for (const [i, x] of leaves.entries()) for (const y of leaves.slice(i + 1)) together.push([x.id, y.id])
      if (item.branches.some(branch => branch.some(inner => inner.tag === "all"))) structure.add("nested all")
      return new Set(ends.flatMap(end => [...end]))
    }
    if (item.twin) return frontier
    if (owner) dependencies.get(owner)!.add(item.id)
    // A second demand adds no order to the action; it is complete before the next item.
    if (predecessors.has(item.id)) {
      structure.add(item.id === CHECKOUT ? "shared prerequisite" : "repeated yield")
      return new Set([...frontier, item.id])
    }
    predecessors.set(item.id, new Set(frontier))
    dependencies.set(item.id, new Set())
    if (item.fails) failing.add(item.id)
    if (guarded) interruptible.add(item.id)
    gates.set(item.id, new Set([...frontier, ...(owner ? gates.get(owner) ?? [] : [])]))
    if (item.timed && item.prereqs.length) structure.add("a timed definition")
    // A definition is a sequence of its own that starts empty, run where the action is first demanded.
    sequence(item.prereqs, new Set(), item.id, guarded)
    return new Set([item.id])
  }
  sequence(program.body, new Set(), undefined, false)
  const order = closure(new Map([...dependencies].map(([id, deps]) => [id, [...deps, ...predecessors.get(id)!]])))
  for (const pair of order) {
    const [before, after] = pair.split("<") as [string, string]
    if (failing.has(before) && !dependencies.get(after)!.has(before)) structure.add("failure stops a later action")
  }
  if (failing.has(CHECKOUT) && dependencies.has(CHECKOUT)) structure.add("shared failure")
  const before = (x: string) => new Set(order.filter(pair => pair.endsWith(`<${x}`)).map(pair => pair.split("<")[0]!))
  const blocked = (x: string) => [x, ...gates.get(x)!].some(id => (id !== x && failing.has(id)) || [...before(id)].some(p => failing.has(p)))
  const settled = [...dependencies.keys()].filter(id => !interruptible.has(id) && !blocked(id)).sort()
  if (failing.size && settled.some(id => !failing.has(id) && [...failing].every(failed => !order.includes(`${id}<${failed}`))))
    structure.add("a sibling finishes after a failure")
  if (program.duplicate !== "none") structure.add(`duplicate id at ${program.duplicate}`)
  return {
    dependencies: Object.fromEntries([...dependencies].map(([id, deps]) => [id, [...deps].sort()]).sort()),
    order, together, failing: [...failing].sort(), settled, structure: [...structure].sort(),
  }
}

/** Reachability over `x → what must complete before x`, as sorted `p<x` pairs. */
const closure = (before: ReadonlyMap<string, ReadonlyArray<string>>): ReadonlyArray<string> => {
  const pairs = new Set<string>()
  for (const id of before.keys()) {
    const seen = new Set<string>(), stack = [...before.get(id) ?? []]
    while (stack.length) {
      const next = stack.pop()!
      if (seen.has(next)) continue
      seen.add(next); pairs.add(`${next}<${id}`)
      stack.push(...before.get(next) ?? [])
    }
  }
  return [...pairs].sort()
}

// ---------------------------------------------------------------------------
// Driver: real actions, a plan-mode run and an executed run.

interface PlannedNode { readonly id: string; readonly dependencies: ReadonlyArray<string>; readonly after: ReadonlyArray<string> }
interface RunObservation {
  readonly outcome: "ok" | "failed"; readonly log: ReadonlyArray<string>; readonly plan?: ReadonlyArray<PlannedNode>; readonly error?: string
}

const driver = async (program: Program, observe: (checkpoint: string, value: unknown) => void) => {
  const [ci, Effect] = await Promise.all([loadCI(), loadEffect()])
  const log: Array<string> = []
  const actions = new Map<string, EffectModule.Effect<unknown, unknown, any>>()
  const key = (node: Extract<Node, { tag: "act" }>) => node.twin ? `${node.id} twin` : node.id
  const sequence = (branch: ReadonlyArray<Node>) => Effect.forEach(branch, run, { discard: true })
  const run = (node: Node): EffectModule.Effect<unknown, unknown, any> => node.tag === "act" ? actions.get(key(node))!
    : node.concurrency === "CI.all" ? ci.all(node.branches.map(sequence))
    : node.concurrency === "CI.all one at a time" ? ci.all(node.branches.map(sequence), { concurrency: 1 })
    : node.concurrency === "CI.all failFast" ? ci.all(node.branches.map(sequence), { failFast: true })
    : Effect.forEach(node.branches, sequence, { concurrency: node.concurrency, discard: true })
  const define = (node: Node): void => {
    if (node.tag === "all") return node.branches.flat().forEach(define)
    node.prereqs.forEach(define)
    if (actions.has(key(node))) return
    const action = ci.step(node.id, function* () {
      for (const prereq of node.prereqs) yield* run(prereq)
      // A handler checks the mode before any side effect, as capability-backed actions do.
      if ((yield* ci.executionMode) === "plan") return
      log.push(`start ${key(node)}`)
      yield* Effect.yieldNow
      yield* Effect.yieldNow
      if (node.fails) { log.push(`fail ${node.id}`); return yield* Effect.fail(`${node.id} failed`) }
      log.push(`end ${node.id}`)
    })
    actions.set(key(node), node.timed ? action.pipe(ci.timeout("1 minute")) : action)
  }
  program.body.forEach(define)
  const workflow = ci.workflow("order", function* () { for (const node of program.body) yield* run(node) })
  const nodes = (plan: CI.WorkflowPlan): ReadonlyArray<PlannedNode> => plan.nodes
    .map(({ id, dependencies, after }) => ({ id, dependencies: [...dependencies].sort(), after: [...after].sort() }))
    .sort((a, b) => a.id < b.id ? -1 : 1)
  const message = (error: unknown) => String((error as Error)?.message ?? error)
  try {
    observe("plan", nodes((await ci.runPromise(workflow, { mode: "plan", output: "silent" })).plan))
  } catch (error) { observe("plan", `throws: ${message(error)}`) }
  observe("plan commands", [...log])
  log.length = 0
  const executed: RunObservation = await ci.runPromise(workflow, { output: "silent" }).then(
    (result) => ({ outcome: "ok" as const, log, plan: nodes(result.plan) }),
    (error) => ({ outcome: "failed" as const, log, error: message(error) }))
  observe("run", executed)
}

// ---------------------------------------------------------------------------
// Checks: one per law, over the same model and driver.

const seen = (trace: ReadonlyArray<Observation>, checkpoint: string) => trace.find(o => o.checkpoint === checkpoint)?.value
const planned = (value: unknown) => Array.isArray(value) ? value as ReadonlyArray<PlannedNode> : undefined
const planOrder = (plan: ReadonlyArray<PlannedNode>) =>
  closure(new Map(plan.map(node => [node.id, [...node.dependencies, ...node.after]])))
const planDependencies = (plan: ReadonlyArray<PlannedNode>) =>
  Object.fromEntries(plan.map(node => [node.id, node.dependencies]).sort())

const SEQUENTIAL = "sequential yields are ordered"
const SIBLINGS = "Effect.all branches are siblings"
const DEPENDENCIES = "definitions stay dependencies"
const SAME_PLAN = "the run records the plan that plan mode shows"
const SETTLED = "CI.all lets every branch finish"
const DUPLICATE = "a duplicate action id fails planning, and the run before the second action starts"

const checkDuplicate = (p: Program, trace: ReadonlyArray<Observation>): Verdict => {
  const run = seen(trace, "run") as RunObservation, plan = seen(trace, "plan")
  const error = "Duplicate CI step id: a1"
  const duplicated = p.duplicate !== "none"
  // A run that an earlier failure stopped reports that failure; any other run reaches the twin.
  const stopped = run.log.some(entry => entry.startsWith("fail "))
  // When a sibling fails too, the run may reach the twin first: either error is right.
  const reported = duplicated && stopped && run.outcome === "failed" ? "the earlier failure"
    : run.error === error ? error : run.outcome
  return differs("plan commands", DUPLICATE, seen(trace, "plan commands"), []) ??
    differs("plan", DUPLICATE, typeof plan === "string" ? plan : "a plan", duplicated ? `throws: ${error}` : "a plan") ??
    differs("run", DUPLICATE, run.log.includes("start a1") && run.log.includes("start a1 twin") ? "both actions named a1 ran" : "at most one ran",
      "at most one ran") ??
    differs("run", DUPLICATE, reported, duplicated ? stopped ? "the earlier failure" : error : run.outcome) ?? pass
}

const checkSequential = (_p: Program, trace: ReadonlyArray<Observation>, e: Expected): Verdict => {
  const plan = planned(seen(trace, "plan")), run = seen(trace, "run") as RunObservation
  if (!plan) return differs("plan", SEQUENTIAL, seen(trace, "plan"), "a plan") ?? pass
  const shown = new Set(planOrder(plan))
  const missing = e.order.filter(pair => !shown.has(pair))
  const outOfOrder = run.log.flatMap((entry, index) => {
    const [kind, id] = entry.split(" ") as [string, string]
    if (kind !== "start") return []
    return e.order.filter(pair => pair.endsWith(`<${id}`)).map(pair => pair.split("<")[0]!)
      .filter(before => !run.log.slice(0, index).includes(`end ${before}`)).map(before => `${id} started before ${before} succeeded`)
  })
  return differs("plan", SEQUENTIAL, missing, []) ?? differs("run", SEQUENTIAL, outOfOrder, []) ??
    differs("run", SEQUENTIAL, run.outcome, e.failing.length ? "failed" : "ok") ?? pass
}

const checkSiblings = (_p: Program, trace: ReadonlyArray<Observation>, e: Expected): Verdict => {
  const plan = planned(seen(trace, "plan")), run = seen(trace, "run") as RunObservation
  if (!plan) return differs("plan", SIBLINGS, seen(trace, "plan"), "a plan") ?? pass
  const owed = new Set(e.order)
  const extra = planOrder(plan).filter(pair => !owed.has(pair))
  const apart = run.outcome !== "ok" ? [] : e.together.filter(([x, y]) => {
    const at = (entry: string) => run.log.indexOf(entry)
    return !(at(`start ${x}`) < at(`end ${y}`) && at(`start ${y}`) < at(`end ${x}`))
  }).map(([x, y]) => `${x} and ${y} did not run together`)
  return differs("plan", SIBLINGS, extra, []) ?? differs("run", SIBLINGS, apart, []) ?? pass
}

const checkDependencies = (_p: Program, trace: ReadonlyArray<Observation>, e: Expected): Verdict => {
  const plan = planned(seen(trace, "plan")), run = seen(trace, "run") as RunObservation
  if (!plan) return differs("plan", DEPENDENCIES, seen(trace, "plan"), "a plan") ?? pass
  // An action a failing sibling interrupted never finished; a later demand may start it again.
  const twice = run.log.flatMap((entry, index) => {
    if (!entry.startsWith("start ")) return []
    const id = entry.slice(6)
    const earlier = run.log.slice(0, index)
    return earlier.includes(`end ${id}`) || earlier.includes(`fail ${id}`) ? [id] : []
  })
  const ids = Object.keys(e.dependencies)
  const unfinished = run.outcome === "ok" ? ids.filter(id => !run.log.includes(`end ${id}`)) : []
  return differs("plan", DEPENDENCIES, planDependencies(plan), e.dependencies) ??
    differs("run", DEPENDENCIES, twice, []) ?? differs("run", DEPENDENCIES, unfinished, []) ?? pass
}

const checkSettled = (_p: Program, trace: ReadonlyArray<Observation>, e: Expected): Verdict => {
  const run = seen(trace, "run") as RunObservation
  const missing = e.settled.filter(id => !run.log.includes(`start ${id}`))
  return differs("run", SETTLED, missing, []) ?? differs("run", SETTLED, run.outcome, e.failing.length ? "failed" : "ok") ?? pass
}

const checkSamePlan = (_p: Program, trace: ReadonlyArray<Observation>, e: Expected): Verdict => {
  const run = seen(trace, "run") as RunObservation
  if (run.outcome !== "ok") return pass
  const plan = planned(run.plan)
  if (!plan) return differs("run", SAME_PLAN, run.plan, "a plan") ?? pass
  return differs("run", SAME_PLAN, planDependencies(plan), e.dependencies) ??
    differs("run", SAME_PLAN, planOrder(plan), e.order) ?? pass
}

// ---------------------------------------------------------------------------
// Histories that reach each edge.

const act = (o: { fails?: boolean; shared?: boolean; timed?: boolean; prereqs?: ReadonlyArray<Item> } = {}): Item =>
  ({ tag: "act", fails: o.fails ?? false, shared: o.shared ?? false, timed: o.timed ?? false, prereqs: o.prereqs ?? [] })
const all = (...branches: ReadonlyArray<ReadonlyArray<Item>>): Item => ({ tag: "all", concurrency: "unbounded", branches })
const again: Item = { tag: "again" }
const H = (body: ReadonlyArray<Item>, checkoutFails = false, duplicate: Duplicate = "none"): OrderHistory =>
  ({ body, checkoutFails, duplicate })

const STATES = ["sequential pair", "all", "all after an action", "after an all", "nested all", "all in a definition",
  "shared prerequisite", "failure stops a later action", "shared failure", "bounded concurrency", "repeated yield", "CI.all", "CI.all one at a time", "CI.all failFast", "a sibling finishes after a failure", "a timed definition"]
const constructed = [
  { name: "lint fails, then deploy", enters: ["sequential pair", "failure stops a later action"],
    build: (): OrderHistory => H([act({ fails: true }), act({ prereqs: [act()] })]) },
  { name: "lint and build together, then deploy", enters: ["all", "after an all"],
    build: (): OrderHistory => H([all([act()], [act()]), act()]) },
  { name: "a fan-out after a checkout", enters: ["all", "all after an action", "sequential pair", "shared prerequisite"],
    build: (): OrderHistory => H([act({ shared: true }), all([act({ shared: true })], [act(), act()])]) },
  { name: "a fan-out inside a fan-out", enters: ["all", "nested all", "after an all", "sequential pair"],
    build: (): OrderHistory => H([all([act(), all([act()], [act()])], [act()]), act()]) },
  { name: "a definition that fans out", enters: ["all in a definition", "sequential pair"],
    build: (): OrderHistory => H([act(), act({ prereqs: [all([act()], [act()]), act()] })]) },
  { name: "a failing branch stops what follows", enters: ["all", "after an all", "failure stops a later action"],
    build: (): OrderHistory => H([all([act({ fails: true })], [act()]), act()]) },
  { name: "two fan-outs in a row", enters: ["all", "after an all"],
    build: (): OrderHistory => H([all([act()], [act()]), all([act()], [act()])]) },
  { name: "three branches, two at a time", enters: ["all", "bounded concurrency", "after an all"],
    build: (): OrderHistory => H([{ tag: "all", concurrency: 2, branches: [[act()], [act()], [act()]] }, act()]) },
  { name: "build read again after lint", enters: ["all", "sequential pair", "repeated yield", "after an all"],
    build: (): OrderHistory => H([all([act(), act(), again], [act()]), act()]) },
  { name: "lint and build through CI.all, then deploy", enters: ["all", "after an all", "CI.all"],
    build: (): OrderHistory => H([{ tag: "all", concurrency: "CI.all", branches: [[act()], [act({ fails: true })]] }, act()]) },
  { name: "CI.all one at a time, after a failure", enters: ["all", "CI.all one at a time", "bounded concurrency", "after an all",
    "failure stops a later action", "a sibling finishes after a failure"],
    build: (): OrderHistory => H([{ tag: "all", concurrency: "CI.all one at a time", branches: [[act({ fails: true })], [act()]] }, act()]) },
  { name: "lint fails while a slow test finishes", enters: ["all", "CI.all", "sequential pair", "after an all",
    "failure stops a later action", "a sibling finishes after a failure"],
    build: (): OrderHistory => H([{ tag: "all", concurrency: "CI.all", branches: [[act({ fails: true })], [act(), act()]] }, act()]) },
  { name: "CI.all failFast stops at the first failure", enters: ["all", "CI.all failFast", "after an all", "failure stops a later action"],
    build: (): OrderHistory => H([{ tag: "all", concurrency: "CI.all failFast", branches: [[act({ fails: true })], [act()]] }, act()]) },
  { name: "a CI.all branch that is a sequence", enters: ["all", "CI.all", "sequential pair", "after an all"],
    build: (): OrderHistory => H([{ tag: "all", concurrency: "CI.all", branches: [[act(), act()], [act()]] }, act()]) },
  { name: "a deploy with a timeout yields its build", enters: ["a timed definition", "sequential pair"],
    build: (): OrderHistory => H([act(), act({ timed: true, prereqs: [act(), act()] })]) },
  { name: "a shared checkout fails", enters: ["shared prerequisite", "shared failure", "failure stops a later action", "sequential pair"],
    build: (): OrderHistory => H([act({ shared: true, prereqs: [act()] }), act({ shared: true })], true) },
]

const history = {
  arbitrary: orderHistory, runs: 100, fixedSeeds: [20261210], states: STATES, constructed,
}

const twin = (at: Duplicate) => `duplicate id at ${at}`
const duplicates = {
  arbitrary: duplicateHistory, runs: 100, fixedSeeds: [20261211],
  states: [twin("start"), twin("end"), twin("definition"), twin("branch"), "failure stops a later action", "repeated yield", "CI.all"],
  measured: STATES.filter(state => !["failure stops a later action", "repeated yield", "CI.all"].includes(state)),
  constructed: [
    { name: "a different action reuses lint's id", enters: [twin("end")], build: (): OrderHistory => H([act(), act()], false, "end") },
    { name: "the reused id comes first", enters: [twin("start")], build: (): OrderHistory => H([act(), act()], false, "start") },
    { name: "a definition yields the reused id", enters: [twin("definition")],
      build: (): OrderHistory => H([act(), act({ prereqs: [act()] })], false, "definition") },
    { name: "a CI.all branch yields the reused id", enters: [twin("branch"), "CI.all"],
      build: (): OrderHistory => H([{ tag: "all", concurrency: "CI.all", branches: [[act()], [act()]] }], false, "branch") },
    { name: "the reused id follows a failure", enters: [twin("end"), "failure stops a later action"],
      build: (): OrderHistory => H([act({ fails: true }), act({ prereqs: [act()] })], false, "end") },
    { name: "one action yielded twice is no duplicate", enters: ["repeated yield"], build: (): OrderHistory => H([act(), again]) },
  ],
}
const reached = (_p: Program, _t: ReadonlyArray<Observation>, e: Expected) => e.structure

const dropAfter = (trace: ReadonlyArray<Observation>) => trace.map(o => o.checkpoint === "plan" && Array.isArray(o.value)
  ? { ...o, value: (o.value as ReadonlyArray<PlannedNode>).map(node => ({ ...node, after: [] })) } : o)

oracleProperty({
  id: "workflow-order/sequential",
  law: {
    statement: "For every program, the plan orders each item of a sequence (a workflow body, an action definition or an Effect.all branch) after every earlier item of that sequence, and a run starts an action only after every action ordered before it succeeded, so an action that follows a failure never starts and the run fails.",
    authority: AUTHORITY, limits: LIMITS,
  },
  owns: ["src/demand-order.ts", "src/index.ts#runStep"],
  histories: history, resolve, model, reached, driver, check: checkSequential,
  calibrations: [
    { name: "the plan drops the after edge", law: SEQUENTIAL, history: { constructed: "lint fails, then deploy" }, corrupt: dropAfter },
    { name: "deploy starts beside lint", law: SEQUENTIAL, history: { constructed: "lint fails, then deploy" },
      corrupt: trace => trace.map(o => o.checkpoint === "run"
        ? { ...o, value: { ...(o.value as RunObservation), log: ["start a1", "start a3", "end a3", "start a2", "end a2", "fail a1"] } } : o) },
  ],
})

oracleProperty({
  id: "workflow-order/siblings",
  law: {
    statement: "For every program, the plan orders nothing that its sequences and definitions do not (Effect.all branches have no path between them), and a successful run starts the first actions of sibling branches together: each starts before the other finishes.",
    authority: AUTHORITY, limits: LIMITS,
  },
  owns: ["src/demand-order.ts", "src/index.ts#runStep"],
  histories: history, resolve, model, reached, driver, check: checkSiblings,
  calibrations: [
    { name: "build is ordered after lint", law: SIBLINGS, history: { constructed: "lint and build together, then deploy" },
      corrupt: trace => trace.map(o => o.checkpoint === "plan" && Array.isArray(o.value)
        ? { ...o, value: (o.value as ReadonlyArray<PlannedNode>).map(node => node.id === "a2" ? { ...node, after: ["a1"] } : node) } : o) },
    { name: "the branches run one after another", law: SIBLINGS, history: { constructed: "lint and build together, then deploy" },
      corrupt: trace => trace.map(o => o.checkpoint === "run"
        ? { ...o, value: { ...(o.value as RunObservation), log: ["start a1", "end a1", "start a2", "end a2", "start a3", "end a3"] } } : o) },
  ],
})

oracleProperty({
  id: "workflow-order/dependencies",
  law: {
    statement: "For every program, the plan's dependencies of each action are exactly the actions its definition yields (an action the body yields has none), each action runs to an end at most once even when several definitions yield it (one that a failing sibling interrupted before it ended may start again when a later CI.all branch demands it), and a run in which nothing fails runs every action to completion.",
    authority: AUTHORITY, limits: LIMITS,
  },
  owns: ["src/demand-order.ts", "src/index.ts#runStep"],
  histories: history, resolve, model, reached, driver, check: checkDependencies,
  calibrations: [
    { name: "the checkout runs twice", law: DEPENDENCIES, history: { constructed: "a fan-out after a checkout" },
      corrupt: trace => trace.map(o => o.checkpoint === "run"
        ? { ...o, value: { ...(o.value as RunObservation), log: [...(o.value as RunObservation).log, "start checkout"] } } : o) },
  ],
})

oracleProperty({
  id: "workflow-order/settled",
  law: {
    statement: "For every program, a run starts every action that no failed action is ordered before and that only CI.all (every branch at once or one at a time, without failFast) runs in parallel with others, even when a sibling branch fails; the run then fails. Effect.all and CI.all with failFast may interrupt a sibling of a failure.",
    authority: "Decision by Eric Clemmons (GitHub ericclemmons), 2026-12-15 docs review: CI.all runs its actions in parallel by default and reports every failure, as Effect.validate does, so workflows need not import effect for it; `failFast: true` keeps Effect.all's interruption. packages/ci/WORKFLOW.md § Concurrency.",
    limits: LIMITS,
  },
  owns: ["src/index.ts#all"],
  histories: history, resolve, model, reached, driver, check: checkSettled,
  calibrations: [
    { name: "the slow test is interrupted when lint fails", law: SETTLED, history: { constructed: "lint fails while a slow test finishes" },
      corrupt: trace => trace.map(o => o.checkpoint === "run"
        ? { ...o, value: { ...(o.value as RunObservation), log: ["start a1", "start a2", "fail a1"] } } : o) },
  ],
})

oracleProperty({
  id: "workflow-order/same-plan",
  law: {
    statement: "For every program in which nothing fails, the plan a run records has the dependencies and the order that plan mode shows for the same program.",
    authority: AUTHORITY, limits: LIMITS,
  },
  owns: ["src/demand-order.ts", "src/index.ts#runStep"],
  histories: history, resolve, model, reached, driver, check: checkSamePlan,
  calibrations: [
    { name: "the run forgets the after edges", law: SAME_PLAN, history: { constructed: "lint and build together, then deploy" },
      corrupt: trace => trace.map(o => o.checkpoint === "run"
        ? { ...o, value: { ...(o.value as RunObservation), plan: (o.value as RunObservation).plan!.map(node => ({ ...node, after: [] })) } } : o) },
  ],
})

oracleProperty({
  id: "workflow-order/duplicate-id",
  law: {
    statement: "For every workflow in which two different steps share an id, planning fails with the `Duplicate CI step id` error, and a run fails with that same error before the second step starts, so two different steps never run under one id; a run that another failure stops first reports that failure. Plan mode never runs a command.",
    authority: "Decision by Eric Clemmons (GitHub ericclemmons), 2026-12-11, on #554: the id keys the step result cache, check reuse, durable steps, workspace commits and reruns, so two different actions must never run under one id; a run stopped earlier by another failure reports that failure. Decision by Eric Clemmons, 2026-12-21: after CI.action was removed (#655), the error and this law say step, not action.",
    limits: "The second step reuses the first step's id and is yielded at the start or end of the body, in a definition, or in a branch of a fan-out. A command is a handler side effect behind the `CI.executionMode` check that capability-backed actions use. " + LIMITS,
  },
  owns: ["src/demand-order.ts", "src/index.ts#runStep", "src/index.ts#registerDefinition", "src/index.ts#executionMode"],
  histories: duplicates, resolve, model, reached, driver, check: checkDuplicate,
  calibrations: [
    { name: "plan mode runs a handler", law: DUPLICATE, history: { constructed: "one action yielded twice is no duplicate" },
      corrupt: trace => trace.map(o => o.checkpoint === "plan commands" ? { ...o, value: ["start a1"] } : o) },
    { name: "planning accepts the reused id", law: DUPLICATE, history: { constructed: "a different action reuses lint's id" },
      corrupt: trace => trace.map(o => o.checkpoint === "plan" ? { ...o, value: [] } : o) },
    { name: "a run with no failure reports another error", law: DUPLICATE, history: { constructed: "a different action reuses lint's id" },
      corrupt: trace => trace.map(o => o.checkpoint === "run"
        ? { ...o, value: { ...(o.value as RunObservation), outcome: "failed", error: "a2 failed" } } : o) },
    { name: "the second action runs under the shared id", law: DUPLICATE, history: { constructed: "a different action reuses lint's id" },
      corrupt: trace => trace.map(o => o.checkpoint === "run"
        ? { ...o, value: { ...(o.value as RunObservation), log: [...(o.value as RunObservation).log, "start a1 twin"] } } : o) },
  ],
})

// ---------------------------------------------------------------------------
// CI.all's result: a flat CI.all over independent actions, in either shape.

interface AllHistory {
  readonly shape: "array" | "record"
  readonly concurrency: "unbounded" | 1 | 2
  /** Each branch: an action that succeeds with its id or fails; `shared` branches first yield one prerequisite. */
  readonly branches: ReadonlyArray<{ readonly fails: boolean; readonly shared: boolean; readonly plain: boolean }>
  readonly sharedFails: boolean
}
interface AllExpected {
  readonly outcome: { readonly ok: unknown } | { readonly failed: ReadonlyArray<string> }
  readonly structure: ReadonlyArray<string>
}

const allHistory: fc.Arbitrary<AllHistory> = fc.record({
  shape: fc.constantFrom("array" as const, "record" as const),
  concurrency: fc.constantFrom("unbounded" as const, 1 as const, 2 as const),
  // `plain`: the branch fails with a string, not an Error.
  branches: fc.array(fc.record({ fails: fails, shared: fc.boolean(), plain: fc.boolean() }), { minLength: 1, maxLength: 4 }),
  sharedFails: fc.constantFrom(false, false, true),
})

// Branch i is action `b<i>`, under key `k<i>` in a record.
const allModel = (h: AllHistory): AllExpected => {
  const structure = new Set<string>([`${h.shape} input`])
  // A branch fails with its prerequisite's error first, else its own; one error per distinct failure.
  const errors = [...new Set(h.branches.flatMap((branch, i) =>
    branch.shared && h.sharedFails ? ["shared failed"] : branch.fails ? [`b${i} failed`] : []))]
  if (errors.length > 1) structure.add("several failures")
  if (errors.length === 1) structure.add("one failure")
  if (h.branches.filter(branch => branch.shared).length > 1 && h.sharedFails) structure.add("a shared failure is one failure")
  if (h.concurrency !== "unbounded") structure.add("bounded concurrency")
  if (errors.length > 1 && h.branches.some(branch => branch.fails && branch.plain && !(branch.shared && h.sharedFails))) structure.add("a failure that is not an Error")
  const values = h.branches.map((_, i) => `b${i}`)
  return {
    outcome: errors.length ? { failed: errors }
      : { ok: h.shape === "array" ? values : Object.fromEntries(values.map((value, i) => [`k${i}`, value])) },
    structure: [...structure].sort(),
  }
}

class BranchFailed extends Data.TaggedError("BranchFailed")<{ readonly message: string }> {}

const allDriver = async (h: AllHistory, observe: (checkpoint: string, value: unknown) => void) => {
  const [ci, Effect] = await Promise.all([loadCI(), loadEffect()])
  const shared = ci.step("shared", function* () {
    if ((yield* ci.executionMode) === "execute" && h.sharedFails) return yield* new BranchFailed({ message: "shared failed" })
  })
  const actions = h.branches.map((branch, i) => ci.step(`b${i}`, function* () {
    if (branch.shared) yield* shared
    yield* Effect.yieldNow
    if (branch.fails) return yield* Effect.fail(branch.plain ? `b${i} failed` : new BranchFailed({ message: `b${i} failed` }))
    return `b${i}`
  }))
  const workflow = ci.workflow("all-result", function* () {
    return h.shape === "array"
      ? yield* ci.all(actions.map(action => action), { concurrency: h.concurrency })
      : yield* ci.all(Object.fromEntries(actions.map((action, i) => [`k${i}`, action])), { concurrency: h.concurrency })
  })
  const outcome = await ci.runPromise(workflow, { output: "silent" }).then(
    result => ({ ok: result.value }),
    (error: unknown) => {
      const message = (value: unknown) => value instanceof Error ? value.message : String(value)
      return { failed: error instanceof ci.StepsFailed
        ? [error.message, ...error.errors.map(message)]
        : [message(error)] }
    })
  observe("outcome", outcome)
}

const ALL_RESULT = "CI.all returns every value in the input's shape, or fails with every distinct failure"
const checkAllResult = (_h: AllHistory, trace: ReadonlyArray<Observation>, e: AllExpected): Verdict => {
  const owed = "failed" in e.outcome && e.outcome.failed.length > 1
    ? { failed: [[`${e.outcome.failed.length} steps failed:`, ...e.outcome.failed.map(failure => `  ${failure}`)].join("\n"), ...e.outcome.failed] }
    : e.outcome
  return differs("outcome", ALL_RESULT, seen(trace, "outcome"), owed) ?? pass
}

const ALL_STATES = ["array input", "record input", "one failure", "several failures", "a shared failure is one failure", "bounded concurrency", "a failure that is not an Error"]
const allConstructed = [
  { name: "test and build return their workspaces", enters: ["array input"],
    build: (): AllHistory => ({ shape: "array", concurrency: "unbounded", branches: [{ fails: false, shared: false, plain: false }, { fails: false, shared: false, plain: false }], sharedFails: false }) },
  { name: "named results, two at a time", enters: ["record input", "bounded concurrency"],
    build: (): AllHistory => ({ shape: "record", concurrency: 2, branches: [{ fails: false, shared: false, plain: false }, { fails: false, shared: true, plain: false }, { fails: false, shared: false, plain: false }], sharedFails: false }) },
  { name: "lint and test both fail", enters: ["array input", "several failures"],
    build: (): AllHistory => ({ shape: "array", concurrency: "unbounded", branches: [{ fails: true, shared: false, plain: false }, { fails: false, shared: false, plain: false }, { fails: true, shared: false, plain: false }], sharedFails: false }) },
  { name: "one failure keeps its own error", enters: ["record input", "one failure"],
    build: (): AllHistory => ({ shape: "record", concurrency: 1, branches: [{ fails: false, shared: false, plain: false }, { fails: true, shared: false, plain: false }], sharedFails: false }) },
  { name: "lint fails with a string while test fails", enters: ["array input", "several failures", "a failure that is not an Error"],
    build: (): AllHistory => ({ shape: "array", concurrency: "unbounded", branches: [{ fails: true, shared: false, plain: true }, { fails: true, shared: false, plain: false }], sharedFails: false }) },
  { name: "a failed checkout is one failure", enters: ["array input", "one failure", "a shared failure is one failure"],
    build: (): AllHistory => ({ shape: "array", concurrency: "unbounded", branches: [{ fails: false, shared: true, plain: false }, { fails: false, shared: true, plain: false }], sharedFails: true }) },
]

oracleProperty({
  id: "workflow-order/all-result",
  law: {
    statement: "For every CI.all over actions given as an array or a record, at any concurrency: when every action succeeds, the result is each action's value in the input's shape (the same order, or the same keys); otherwise it fails with every distinct failure, a single failure as itself and several as one AggregateError listing them in input order, whose message names each failure (an Error by its message, any other value as a string), and a prerequisite that several actions share fails once.",
    authority: "Decision by Eric Clemmons (GitHub ericclemmons), 2026-12-15 docs review: CI.all covers Effect.validate, so the result of CI.all([...]) gates what follows and users need not import effect. packages/ci/WORKFLOW.md § Concurrency.",
    limits: "A flat CI.all without failFast over independent actions; a branch either succeeds with its id or fails with an Error or a string; branches may share one prerequisite.",
  },
  owns: ["src/index.ts#all", "src/index.ts#mapActions", "src/index.ts#settle", "src/index.ts#failedTogether"],
  histories: { arbitrary: allHistory, runs: 60, fixedSeeds: [20261215], states: ALL_STATES, constructed: allConstructed },
  resolve: (h: AllHistory) => h, model: allModel, reached: (_h: AllHistory, _t: ReadonlyArray<Observation>, e: AllExpected) => e.structure,
  driver: allDriver, check: checkAllResult,
  calibrations: [
    { name: "the record comes back as an array", law: ALL_RESULT, history: { constructed: "named results, two at a time" },
      corrupt: trace => trace.map(o => o.checkpoint === "outcome" ? { ...o, value: { ok: ["b0", "b1", "b2"] } } : o) },
    { name: "only the first failure is reported", law: ALL_RESULT, history: { constructed: "lint and test both fail" },
      corrupt: trace => trace.map(o => o.checkpoint === "outcome" ? { ...o, value: { failed: ["b0 failed"] } } : o) },
  ],
})
