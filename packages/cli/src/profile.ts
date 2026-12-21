/** `ci profile`: where a host run's wall clock went, from its Workflow events
 * (`/runs/<id>/events`). One row per phase: the checkout, the plan, and each
 * check, split into its preparation (every command before its last: the
 * Container's start, clone and install) and its own command (the last). */

export interface RunEvent {
  readonly type: string
  readonly timestamp: number
  readonly stepName?: string
}

export interface Phase {
  readonly name: string
  /** Seconds from the run's first event. */
  readonly startS: number
  /** Seconds before the phase's own command started: 0 for checkout and plan. */
  readonly prepareS: number
  readonly runS: number
  readonly endS: number
}

export interface Profile {
  readonly runId: string
  readonly totalS: number
  readonly phases: ReadonlyArray<Phase>
}

const seconds = (ms: number) => Math.round(ms / 100) / 10

/** `checkout-1`, `command:["test",3]:result-1`. */
const commandOf = (stepName: string) => {
  const match = /^command:\["((?:[^"\\]|\\.)*)",(\d+)\]:/.exec(stepName)
  return match ? { job: JSON.parse(`"${match[1]}"`) as string, index: Number(match[2]) } : undefined
}

export const profileOf = (runId: string, events: ReadonlyArray<RunEvent>): Profile => {
  if (!events.length) return { runId, totalS: 0, phases: [] }
  const t0 = Math.min(...events.map(event => event.timestamp))
  const t1 = Math.max(...events.map(event => event.timestamp))
  const first = new Map<string, number>()
  const last = new Map<string, number>()
  for (const { stepName, timestamp } of events) {
    if (!stepName) continue
    if (!first.has(stepName)) first.set(stepName, timestamp)
    last.set(stepName, timestamp)
  }
  const span = (names: ReadonlyArray<string>) => names.length
    ? { start: Math.min(...names.map(name => first.get(name)!)), end: Math.max(...names.map(name => last.get(name)!)) }
    : undefined
  const phases: Phase[] = []
  const checkout = span([...first.keys()].filter(name => /^checkout(:|-)/.test(name)))
  if (checkout) phases.push({ name: "checkout", startS: seconds(checkout.start - t0), prepareS: 0,
    runS: seconds(checkout.end - checkout.start), endS: seconds(checkout.end - t0) })
  // Each command's steps (id, launch, result, file reads), by job and index.
  const jobs = new Map<string, Map<number, string[]>>()
  for (const name of first.keys()) {
    const command = commandOf(name)
    if (!command) continue
    const commands = jobs.get(command.job) ?? new Map<number, string[]>()
    commands.set(command.index, [...(commands.get(command.index) ?? []), name])
    jobs.set(command.job, commands)
  }
  const planned: Phase[] = []
  for (const [job, commands] of jobs) {
    const indexes = [...commands.keys()].sort((a, b) => a - b)
    const whole = span(indexes.flatMap(index => commands.get(index)!))!
    const own = span(commands.get(indexes.at(-1)!)!)!
    // The plan is the project's workflow: its commands are all its own.
    const plan = job === "project workflow"
    planned.push({ name: plan ? "plan" : job, startS: seconds(whole.start - t0),
      prepareS: plan ? 0 : seconds(own.start - whole.start), runS: seconds((plan ? whole : own).end - (plan ? whole : own).start),
      endS: seconds(whole.end - t0) })
  }
  planned.sort((a, b) => (a.name === "plan" ? -1 : b.name === "plan" ? 1 : a.startS - b.startS || a.endS - b.endS))
  return { runId, totalS: seconds(t1 - t0), phases: [...phases, ...planned] }
}

const pad = (value: string, width: number) => value.padEnd(width)
const num = (value: number) => `${value.toFixed(1)}s`.padStart(8)
const delta = (before: number, after: number) => {
  const change = Math.round((after - before) * 10) / 10
  return (change === 0 ? "=" : `${change > 0 ? "+" : ""}${change.toFixed(1)}s`).padStart(9)
}

/** A table; with a second profile, before → after per phase. */
export const renderProfile = (profile: Profile, after?: Profile): string => {
  const names = [...new Set([...profile.phases, ...(after?.phases ?? [])].map(phase => phase.name))]
  const width = Math.max(8, ...names.map(name => name.length))
  if (!after) {
    const lines = [`${pad("phase", width)}    start  prepare      run      end`]
    for (const phase of profile.phases)
      lines.push(`${pad(phase.name, width)} ${num(phase.startS)} ${num(phase.prepareS)} ${num(phase.runS)} ${num(phase.endS)}`)
    lines.push(`${pad("total", width)} ${" ".repeat(26)} ${num(profile.totalS)}`)
    return [`run ${profile.runId}`, ...lines].join("\n")
  }
  const lines = [`${pad("phase", width)}  prepare before → after       run before → after       end before → after`]
  const empty: Phase = { name: "", startS: 0, prepareS: 0, runS: 0, endS: 0 }
  for (const name of names) {
    const a = profile.phases.find(phase => phase.name === name) ?? empty
    const b = after.phases.find(phase => phase.name === name) ?? empty
    lines.push(`${pad(name, width)} ${num(a.prepareS)} ${num(b.prepareS)} ${delta(a.prepareS, b.prepareS)} ${num(a.runS)} ${num(b.runS)} ${delta(a.runS, b.runS)} ${num(a.endS)} ${num(b.endS)} ${delta(a.endS, b.endS)}`)
  }
  lines.push(`${pad("total", width)} ${" ".repeat(64)} ${num(profile.totalS)} ${num(after.totalS)} ${delta(profile.totalS, after.totalS)}`)
  return [`before ${profile.runId}`, `after  ${after.runId}`, ...lines].join("\n")
}

/** A run id, or its URL (`…/runs/<id>`). */
export const runIdOf = (value: string): string => {
  const match = /\/runs\/([^/?#]+)/.exec(value)
  return decodeURIComponent(match ? match[1]! : value)
}

/** The run's events (newline-delimited JSON; the stream ends with the run). */
export const parseEvents = (body: string): RunEvent[] => body.split("\n").flatMap(line => {
  if (!line.trim().startsWith("{")) return []
  try {
    const event = JSON.parse(line) as Partial<RunEvent>
    return typeof event.type === "string" && typeof event.timestamp === "number" ? [event as RunEvent] : []
  } catch { return [] }
})
