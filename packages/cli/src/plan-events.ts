import { isDeepStrictEqual } from "node:util"
import type { Event, EventTag, WorkflowPlan } from "@effect-ci/ci"
import { eventFromName, formatPlan, matchesCondition } from "@effect-ci/ci/internal"

/** An event `ci plan` runs the workflow's handler for, when it is told no other. */
export interface PlannedEvent {
  readonly title: string
  readonly event: Event
  /** Its content is made up: a handler that needs a real flag, alert or body can't be planned, which is no failure. */
  readonly example?: true
}

/** By its handler: what each event is called, and what it looks like. */
const names: Readonly<Record<EventTag, ReadonlyArray<readonly [title: string, name: string, ref: string | undefined, payload?: object]>>> = {
  Push: [["Push to main", "push", "refs/heads/main"], ["Push to another branch", "push", "refs/heads/another-branch"]],
  PullRequest: [["Pull request", "pull_request", "refs/pull/1/merge", { action: "opened", number: 1, pull_request: { number: 1, base: { ref: "main" } } }]],
  MergeQueue: [["Merge queue", "merge_group", "refs/effect-ci/queue/main/next", { merge_group: { base_ref: "refs/heads/main" } }]],
  Dispatch: [["Manual run", "workflow_dispatch", "refs/heads/main"]],
  Schedule: [["Schedule", "schedule", "refs/heads/main"]],
  FlagChanged: [["Flag changed", "flag_changed", undefined, { flag: "example", enabled: true }]],
  MainFailed: [["Main failed", "main_failed", undefined, { commit: "0".repeat(40), failed: [{ check: "test", error: "example" }], run: "https://example.com/runs/example", inARow: 1 }]],
  WorkersAlert: [["Workers alert", "workers_alert", undefined, { worker: "example", alert: "example" }]],
  SlackReaction: [["Slack reaction", "slack_reaction", undefined, { reaction: "example", message: { channel: "example", ts: "0" } }]],
  Webhook: [["Webhook", "webhook", undefined, { name: "example", body: {} }]],
  Other: [["Other event", "example", undefined]],
}
const examples = new Set<EventTag>(["FlagChanged", "MainFailed", "WorkersAlert", "SlackReaction", "Webhook", "Other"])

/** What to plan for each of the workflow's handlers, in ci.ts's order. A fixed set: what a handler asks its event isn't looked at. */
export const plannedEvents = (routes: ReadonlyArray<EventTag>, checkout: { readonly sha?: string; readonly dirty?: boolean }): ReadonlyArray<PlannedEvent> =>
  routes.flatMap(tag => names[tag].map(([title, name, ref, payload]) => ({
    title, event: eventFromName(name, { ...checkout, provider: "local", ...(ref ? { ref } : {}), ...(payload ? { payload } : {}) }),
    ...(examples.has(tag) ? { example: true as const } : {}),
  })))

/** One event's plan, or why it has none. */
export type EventPlan = PlannedEvent & ({ readonly plan: WorkflowPlan } | { readonly error: { readonly code: string; readonly message: string } })
/** `sameAs`: the title of an event before it with the same plan. */
export type ShownPlan = EventPlan & { readonly sameAs?: string }

/** Only what runs for `event`: under its own heading, a step `CI.when` skips is no part of it. */
export const runsFor = (plan: WorkflowPlan, event: Event): WorkflowPlan => {
  const skipped = new Set(plan.nodes.filter(({ condition }) => condition && !matchesCondition(condition, event)).map(({ id }) => id))
  const kept = (ids: ReadonlyArray<string>) => ids.filter(id => !skipped.has(id))
  return { ...plan, nodes: plan.nodes.filter(({ id, rollbackFor }) => !skipped.has(id) && !(rollbackFor && skipped.has(rollbackFor)))
    .map(node => ({ ...node, after: kept(node.after), dependencies: kept(node.dependencies) })) }
}

/** The steps as `ci plan` prints them, without the lines that name the workflow. */
const stepsOf = (plan: WorkflowPlan) => formatPlan(plan).split("\n").slice(3).join("\n")

const alike = (one: EventPlan, other: EventPlan) => "plan" in one && "plan" in other && isDeepStrictEqual(one.plan.nodes, other.plan.nodes)

/** Two pushes with one plan are one event. Any other event with the plan of one before it says so. */
export const eachOnce = (plans: ReadonlyArray<EventPlan>): ReadonlyArray<ShownPlan> => {
  const shown: Array<ShownPlan> = []
  for (const each of plans) {
    const before = shown.at(-1), same = "plan" in each && each.plan.nodes.length ? shown.find(other => alike(other, each)) : undefined
    if (before?.event._tag === each.event._tag && alike(before, each)) shown[shown.length - 1] = { ...before, title: each.event._tag }
    else shown.push(same ? { ...each, sameAs: same.title } : each)
  }
  return shown
}

export const formatPlans = (workflow: string, environment: string, plans: ReadonlyArray<ShownPlan>): string => [
  `CI plan: ${workflow}`, `Environment: ${environment}`,
  ...plans.flatMap(each => ["", `▸ ${each.title}`,
    "error" in each ? each.example ? `  needs a real event: ${each.error.message}` : `  Error [${each.error.code}]: ${each.error.message}`
      : each.sameAs ? `  same as ${each.sameAs}` : stepsOf(each.plan) || "  nothing to run"]),
].join("\n")
