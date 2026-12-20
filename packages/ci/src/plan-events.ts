/**
 * Plans a workflow whose body branches on the event with plain JavaScript:
 *
 *   if (event._tag === "Push" && event.branch === "main") yield* deploy
 *
 * A plan runs nothing, so it can afford to run the body more than once. When the
 * body reads the event, the plan runs it once per representative event and
 * merges the graphs: a step that only some events reach gets the condition those
 * events share, the same `if:` line `CI.when` prints. A body that never reads
 * the event plans once, exactly as before.
 *
 * The condition is observed, not proven: a branch no representative event takes
 * (say, a tag push when the set has none) is missing from the plan.
 */
import type { Condition, Event, PlanNode, WorkflowPlan } from "./index.ts"
import { eventFromName } from "./event.ts"

/** The fields a body reads to decide something. Reading `sha` or `source` decides nothing. */
const deciding = new Set<PropertyKey>(["_tag", "ref", "branch", "base", "number", "action", "name", "raw"])

/** Wraps an event so a planner can tell whether the body read a deciding field. */
export const watchEvent = (event: Event): { readonly event: Event; readonly read: () => boolean } => {
  let read = false
  const watched = new Proxy(event, {
    get(target, key, receiver) {
      if (deciding.has(key)) read = true
      return Reflect.get(target, key, receiver)
    },
  })
  return { event: watched, read: () => read }
}

/** Push to the default branch, push to another branch, a pull request into the default branch, and a manual run. */
export const representativeEvents = (base: Event, defaultBranch = "main"): ReadonlyArray<Event> => {
  const { _tag: _, raw, ref: __, branch: ___, ...shared } = base as Event & { readonly branch?: string }
  const fields = { ...shared, provider: raw.provider }
  const main = `refs/heads/${defaultBranch}`
  return [
    eventFromName("push", { ...fields, ref: main }),
    eventFromName("push", { ...fields, ref: "refs/heads/feature" }),
    eventFromName("pull_request", {
      ...fields,
      ref: "refs/pull/1/merge",
      payload: { number: 1, action: "opened", pull_request: { number: 1, base: { ref: defaultBranch } } },
    }),
    eventFromName("workflow_dispatch", { ...fields, ref: main }),
  ]
}

const eventCondition = (event: Event): Condition => ({
  _tag: "all",
  conditions: [
    { _tag: "event", oneOf: [event._tag === "Other" ? event.name : event._tag] },
    ...(event.ref ? [{ _tag: "ref" as const, oneOf: [event.ref] }] : []),
  ],
})

/** The smallest condition this simple shape allows: whole event kinds, or kind and ref pairs. */
export const conditionFor = (reached: ReadonlyArray<Event>, all: ReadonlyArray<Event>): Condition | undefined => {
  if (reached.length === all.length) return undefined
  const tags = [...new Set(reached.map(event => event._tag))]
  const whole = tags.filter(tag => all.filter(event => event._tag === tag).every(event => reached.includes(event)))
  const parts: Array<Condition> = []
  if (whole.length > 0) parts.push({ _tag: "event", oneOf: whole })
  for (const event of reached) if (!whole.includes(event._tag)) parts.push(eventCondition(event))
  return parts.length === 1 ? parts[0] : { _tag: "any", conditions: parts }
}

const union = (left: ReadonlyArray<string>, right: ReadonlyArray<string>) => [...new Set([...left, ...right])]

const andCondition = (left: Condition | undefined, right: Condition | undefined): Condition | undefined =>
  left && right ? { _tag: "all", conditions: [left, right] } : left ?? right

/**
 * Merges one plan per event into a single plan. Nodes keep the order they first
 * appear in; edges are unioned; a node missing from some plans gets the
 * condition of the events whose plans hold it, on top of any `CI.when` condition.
 */
export const mergeEventPlans = (
  runs: ReadonlyArray<{ readonly event: Event; readonly plan: WorkflowPlan }>,
): WorkflowPlan => {
  const first = runs[0]
  if (!first) throw new Error("mergeEventPlans needs at least one plan")
  const nodes = new Map<string, PlanNode>()
  const reached = new Map<string, Array<Event>>()
  for (const { event, plan } of runs) {
    for (const node of plan.nodes) {
      const existing = nodes.get(node.id)
      nodes.set(node.id, existing
        ? { ...existing, after: union(existing.after, node.after), dependencies: union(existing.dependencies, node.dependencies) }
        : node)
      reached.set(node.id, [...(reached.get(node.id) ?? []), event])
    }
  }
  const events = runs.map(run => run.event)
  return {
    ...first.plan,
    nodes: [...nodes.values()].map((node) => {
      const condition = andCondition(conditionFor(reached.get(node.id) ?? [], events), node.condition)
      const { condition: _, ...rest } = node
      return condition ? { ...rest, condition } : rest
    }),
  }
}
