/** Time budgets: where a host run's wait went before its checks started, from its Workflow's own
 * step timings (`/runs/<id>/events`), against the project's `.agents/budgets.json`. */
import type { RunEvent } from "./profile.ts"

/** In order. The first five are the wait before the slowest check's own command starts, end to
 * end with no gap, so they add up to it. */
export const beforeCheck = ["run start", "plan", "checkout", "container start", "install"] as const
export const phaseNames = [...beforeCheck, "finish", "land"] as const
export type PhaseName = typeof phaseNames[number]

export interface Budgets {
  /** false: a plan that starts a Container fails. */
  readonly planContainer?: boolean
  readonly phases: Partial<Record<PhaseName, {
    /** Seconds this phase should take. */
    readonly budget: number
    /** Over budget today: the check holds it here until it improves. Lower it as it does; delete it at budget. */
    readonly hold?: number
    readonly owner?: string
  }>>
}

export interface RunPhases {
  readonly runId: string
  readonly planContainer: boolean
  /** The check whose own command started last; undefined when the run had none to run. */
  readonly check?: string
  readonly seconds: Partial<Record<PhaseName, number>>
}

/** The host's own steps, not the project's checks. */
const hostJobs = new Set(["checkout", "project workflow", "planned checks", "installed workspace"])

export const phasesOf = (runId: string, events: ReadonlyArray<RunEvent>): RunPhases => {
  const steps = new Map<string, { start: number; end: number }>()
  let t0 = Infinity, t1 = -Infinity
  for (const { stepName, timestamp } of events) {
    t0 = Math.min(t0, timestamp)
    t1 = Math.max(t1, timestamp)
    if (!stepName) continue
    // A run in a project's own image names its steps `<image>:command:[…`.
    const name = stepName.replace(/^[^:["]+:(?=(?:command|file|slot|checkout|supersede)[:-])/, "")
    const step = steps.get(name)
    if (step) { step.start = Math.min(step.start, timestamp); step.end = Math.max(step.end, timestamp) }
    else steps.set(name, { start: timestamp, end: timestamp })
  }
  const span = (pattern: RegExp) => {
    const found = [...steps].filter(([name]) => pattern.test(name)).map(([, step]) => step)
    return found.length ? { start: Math.min(...found.map(step => step.start)), end: Math.max(...found.map(step => step.end)) } : undefined
  }
  const planContainer = [...steps.keys()].some(name => name.startsWith('command:["project workflow",'))
  const checkout = span(/^checkout[:-]/)
  const started = (span(/^supersede:start/) ?? span(/^workspace-lineage:/))?.end ?? checkout?.start
  if (started === undefined) return { runId, planContainer, seconds: {} }

  // Each check: its first step, its first command, and its own command (the last one).
  const jobs = new Map<string, { first: number; commands: Map<number, { start: number; end: number }> }>()
  for (const [name, step] of steps) {
    const match = /^(command|file|slot):\[?"((?:[^"\\]|\\.)*)"(?:,(\d+))?/.exec(name)
    if (!match || hostJobs.has(match[2]!)) continue
    const job = jobs.get(match[2]!) ?? { first: Infinity, commands: new Map() }
    job.first = Math.min(job.first, step.start)
    if (match[1] === "command") {
      const command = job.commands.get(Number(match[3])) ?? { start: Infinity, end: -Infinity }
      job.commands.set(Number(match[3]), { start: Math.min(command.start, step.start), end: Math.max(command.end, step.end) })
    }
    jobs.set(match[2]!, job)
  }
  const checks = [...jobs].filter(([, job]) => job.commands.size).map(([name, { first, commands }]) =>
    ({ name, first, prepare: commands.get(Math.min(...commands.keys()))!.start, own: commands.get(Math.max(...commands.keys()))! }))
  const seconds = (ms: number) => Math.round(Math.max(0, ms) / 100) / 10
  // Nothing to run (a landing that reused every check): the whole run is what landing costs.
  if (!checks.length) return { runId, planContainer, seconds: { land: seconds(t1 - t0) } }

  // Not a step that waited for other checks to end (a deploy after them): that wait isn't overhead.
  const firstDone = Math.min(...checks.map(check => check.own.end))
  const slowest = checks.filter(check => check.first < firstDone).reduce((a, b) => b.own.start > a.own.start ? b : a)
  const checkedOut = checkout ?? { start: slowest.first, end: slowest.first }
  return { runId, planContainer, check: slowest.name, seconds: {
    "run start": seconds(started - t0),
    // Its lookup before the checkout, and whatever it ran after it.
    plan: seconds(checkedOut.start - started + slowest.first - checkedOut.end),
    checkout: seconds(checkedOut.end - checkedOut.start),
    // With the check's own checkout: one step starts the Container and checks out in it.
    "container start": seconds(slowest.prepare - slowest.first),
    install: seconds(slowest.own.start - slowest.prepare),
    finish: seconds(t1 - Math.max(...checks.map(check => check.own.end))),
  } }
}

export interface BudgetRow {
  readonly phase: PhaseName
  /** The median of the runs that have this phase. */
  readonly actualS: number
  readonly budgetS: number
  readonly holdS?: number
  readonly owner?: string
  readonly over: boolean
}
export interface BudgetReport {
  readonly ok: boolean
  readonly runs: ReadonlyArray<RunPhases>
  readonly rows: ReadonlyArray<BudgetRow>
  readonly failures: ReadonlyArray<string>
}

const median = (values: ReadonlyArray<number>) => {
  const sorted = [...values].sort((a, b) => a - b)
  const middle = sorted.length >> 1
  return sorted.length % 2 ? sorted[middle]! : Math.round((sorted[middle - 1]! + sorted[middle]!) * 5) / 10
}

/** Each phase's median against its limit, so one cold Container among three runs fails nothing.
 * A plan's Container is a fact, not a time: one run is enough. */
export const checkBudgets = (budgets: Budgets, runs: ReadonlyArray<RunPhases>): BudgetReport => {
  const rows = phaseNames.flatMap((phase): BudgetRow[] => {
    const limit = budgets.phases[phase]
    const values = runs.flatMap(run => run.seconds[phase] ?? [])
    if (!limit || !values.length) return []
    const actualS = median(values)
    return [{ phase, actualS, budgetS: limit.budget, ...(limit.hold === undefined ? {} : { holdS: limit.hold }),
      ...(limit.owner ? { owner: limit.owner } : {}), over: actualS > Math.max(limit.budget, limit.hold ?? 0) }]
  })
  const failures = [
    ...(budgets.planContainer === false ? runs.filter(run => run.planContainer)
      .map(run => `plan used a Container and should need none (${run.runId})`) : []),
    ...rows.filter(row => row.over).map(row => `${row.phase} took ${row.actualS.toFixed(1)}s, budget ${row.budgetS.toFixed(1)}s${
      row.holdS === undefined ? "" : `, held at ${row.holdS.toFixed(1)}s`}${row.owner ? ` (${row.owner})` : ""}`),
  ]
  return { ok: !failures.length, runs, rows, failures }
}

export const renderBudgets = ({ runs, rows, failures }: BudgetReport): string => {
  const cell = (value: number | undefined) => (value === undefined ? "" : `${value.toFixed(1)}s`).padStart(8)
  const before = rows.filter(row => (beforeCheck as ReadonlyArray<string>).includes(row.phase))
  const sum = (values: ReadonlyArray<number>) => values.reduce((total, value) => total + value, 0)
  return [
    runs.length === 1 ? `run ${runs[0]!.runId}` : `median of ${runs.length} runs: ${runs.map(run => run.runId).join(", ")}`,
    `${"phase".padEnd(16)}   actual   budget     held`,
    ...rows.map(row => `${row.phase.padEnd(16)} ${cell(row.actualS)} ${cell(row.budgetS)} ${cell(row.holdS)}${row.over ? "  ✗" : ""}`),
    ...(before.length === beforeCheck.length ? [`${"before a check".padEnd(16)} ${cell(sum(before.map(row => row.actualS)))} ${cell(sum(before.map(row => row.budgetS)))}`] : []),
    ...failures.map(failure => `✗ ${failure}`),
  ].join("\n")
}

/** `.agents/budgets.json`, checked: a misspelled phase would never fail. */
export const parseBudgets = (text: string): Budgets => {
  const value = JSON.parse(text) as Budgets
  if (!value || typeof value.phases !== "object" || !value.phases) throw Error("needs phases")
  for (const [name, limit] of Object.entries(value.phases)) {
    if (!(phaseNames as ReadonlyArray<string>).includes(name)) throw Error(`unknown phase "${name}" (${phaseNames.join(", ")})`)
    if (!(limit!.budget >= 0) || (limit!.hold !== undefined && !(limit!.hold > limit!.budget))) throw Error(`${name}: budget is seconds, and hold is above it`)
  }
  return value
}
