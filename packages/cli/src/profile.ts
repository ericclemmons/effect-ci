/** `ci profile`: where a host run's wall clock went, from its Workflow events
 * (`/runs/<id>/events`). One row per phase: the checkout, the plan, and each
 * check, split into its preparation (every command before its last: the
 * Container's start, clone and install) and its own command (the last). */

export interface RunEvent {
  readonly type: string
  readonly timestamp: number
  readonly stepName?: string
  /** A completed step's result. Only its `spans` are read, and of those only names and times. */
  readonly output?: unknown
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

export interface TimelineRow {
  /** A check, or `run` for what the host does for the whole run. */
  readonly lane: string
  readonly name: string
  readonly startMs: number
  readonly endMs: number
  /** What the host found out about the machine: CPUs, model, a fixed count's time, where, size, started from what. */
  readonly machine?: Readonly<Record<string, string | number>>
  /** No span says what happened in this time. */
  readonly uncovered?: true
}
export interface Timeline { readonly runId: string; readonly totalMs: number; readonly uncoveredMs: number; readonly rows: ReadonlyArray<TimelineRow> }

/** What a Workflow step does, in words, and whose it is. An unknown step keeps its own name. */
const stepOf = (stepName: string): { readonly lane: string; readonly name: string } => {
  const plain = stepName.replace(/-\d+$/, "")
  const command = /^command:\["((?:[^"\\]|\\.)*)",(\d+)\]((?:#\d+)?):(.+)$/.exec(plain)
  const laneOf = (job: string) => { const lane = JSON.parse(`"${job}"`) as string; return lane === "project workflow" ? "plan" : lane }
  if (command) {
    const [, job, index, again, part] = command
    const name = part === "result" ? `command ${index} runs` : part === "launch" ? `launch command ${index}` : part === "id" ? `name command ${index}` : `command ${index}: ${part}`
    return { lane: laneOf(job!), name: again ? `${name} (try ${again.slice(1)})` : name }
  }
  const file = /^file:\["((?:[^"\\]|\\.)*)",\d+,"(\w+)"\]$/.exec(plain)
  if (file) return { lane: laneOf(file[1]!), name: `file ${file[2]}` }
  const own = /^(slot|start|check|pause):"((?:[^"\\]|\\.)*)"(?:#\d+)?(:granted)?$/.exec(plain)
  if (own) return { lane: laneOf(own[2]!), name: own[3] ? "wait for a free machine" : { slot: "ask for a free machine", start: "machine start", check: "record the result", pause: "stop the machine" }[own[1]!]! }
  const machine = /^(.+):(checkpoint-.+|restore)$/.exec(plain)
  if (machine) return { lane: laneOf(machine[1]!), name: machine[2] === "restore" ? "restore the workspace" : "save the workspace" }
  const approval = /^approval:(request:)?([^:]+):.+$/.exec(plain)
  if (approval) return { lane: laneOf(approval[2]!), name: approval[1] ? "ask for approval" : "wait for approval" }
  return { lane: "run", name: plain }
}

interface Interval { readonly startMs: number; readonly endMs: number }
/** The parts of `from`–`to` that none of `covered` is in. */
const gapsIn = (covered: ReadonlyArray<Interval>, from: number, to: number): ReadonlyArray<Interval> => {
  const gaps: Interval[] = []
  let at = from
  for (const { startMs, endMs } of [...covered].sort((a, b) => a.startMs - b.startMs)) {
    if (startMs > at) gaps.push({ startMs: at, endMs: Math.min(startMs, to) })
    at = Math.max(at, endMs)
    if (at >= to) break
  }
  if (at < to) gaps.push({ startMs: at, endMs: to })
  return gaps
}

/** Every operation of a run with its time: its Workflow's steps, and what their Containers say they did.
 * A step the Container accounts for is replaced by those parts, and what they leave over is uncovered:
 * a check's first file read waits for its whole setup and checkout, and is no slow read. */
export const timelineOf = (runId: string, events: ReadonlyArray<RunEvent>): Timeline => {
  if (!events.length) return { runId, totalMs: 0, uncoveredMs: 0, rows: [] }
  const t0 = Math.min(...events.map(event => event.timestamp)), totalMs = Math.max(...events.map(event => event.timestamp)) - t0
  const started = new Map<string, number>()
  const steps: TimelineRow[] = [], parts: TimelineRow[] = []
  const at = (type: string) => events.find(event => event.type === type)?.timestamp
  const queued = at("workflow_queued"), begun = at("workflow_running") ?? at("workflow_started")
  if (queued !== undefined && begun !== undefined) steps.push({ lane: "run", name: "Workflow queued", startMs: queued - t0, endMs: begun - t0 })
  for (const { type, stepName, timestamp, output } of events) {
    if (!stepName) continue
    if (/^(step|wait|sleep)_started$/.test(type)) { if (!started.has(stepName)) started.set(stepName, timestamp) }
    else if (/^(step|wait|sleep)_(completed|failed|errored|timed_out)$/.test(type)) {
      const { lane, name } = stepOf(stepName)
      steps.push({ lane, name, startMs: (started.get(stepName) ?? timestamp) - t0, endMs: timestamp - t0 })
      const spans = typeof output === "object" && output !== null && "spans" in output && Array.isArray(output.spans) ? output.spans as ReadonlyArray<unknown> : []
      for (const span of spans) if (typeof span === "object" && span !== null && "name" in span && "start" in span && "end" in span
        && typeof span.name === "string" && typeof span.start === "number" && typeof span.end === "number")
        parts.push({ lane, name: span.name, startMs: Math.max(0, span.start - t0), endMs: Math.min(totalMs, span.end - t0),
          ...("machine" in span && typeof span.machine === "object" && span.machine !== null ? { machine: span.machine as Readonly<Record<string, string | number>> } : {}) })
    }
  }
  // A command's own run is never the Container's preparation, however far apart the two clocks are.
  const known = steps.filter(step => /^command \d+ runs/.test(step.name) || !parts.some(part => part.lane === step.lane && part.startMs < step.endMs && part.endMs > step.startMs)).concat(parts)
  // Measuring a machine runs beside its work, so it covers nothing.
  // A check's own gaps, from its first operation to its last; then the run's, where no check was there.
  const rows = [...known]
  for (const lane of new Set(known.map(row => row.lane).filter(lane => lane !== "run"))) {
    const own = known.filter(row => row.lane === lane && !row.machine)
    if (!own.length) continue
    for (const gap of gapsIn(own, Math.min(...own.map(row => row.startMs)), Math.max(...own.map(row => row.endMs)))) rows.push({ lane, name: "not covered", ...gap, uncovered: true })
  }
  rows.push(...gapsIn(rows.filter(row => !row.machine), 0, totalMs).map(gap => ({ lane: "run", name: "not covered", ...gap, uncovered: true as const })))
  rows.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs)
  return { runId, totalMs, uncoveredMs: gapsIn(known.filter(row => !row.machine), 0, totalMs).reduce((sum, gap) => sum + gap.endMs - gap.startMs, 0), rows }
}

/** The run as a waterfall, a bar for each operation. Those under `leastMs` are counted, not drawn. */
export const renderTimeline = ({ runId, totalMs, uncoveredMs, rows }: Timeline, leastMs = 100, width = 40): string => {
  const shown = rows.filter(row => row.endMs - row.startMs >= leastMs), small = rows.filter(row => row.endMs - row.startMs < leastMs)
  const s = (ms: number) => `${(ms / 1000).toFixed(2)}s`.padStart(8)
  const lanes = Math.max(3, ...shown.map(row => row.lane.length)), names = Math.max(4, ...shown.map(row => row.name.length))
  const scale = (ms: number) => Math.round(ms / Math.max(1, totalMs) * width)
  const sum = (some: ReadonlyArray<TimelineRow>) => (some.reduce((total, row) => total + row.endMs - row.startMs, 0) / 1000).toFixed(2)
  const covered = small.filter(row => !row.uncovered), gaps = small.length - covered.length
  return [`run ${runId}`,
    ...shown.map(row => {
      const start = Math.min(scale(row.startMs), width - 1)
      return `${s(row.startMs)} ${s(row.endMs - row.startMs)}  ${row.lane.padEnd(lanes)}  ${row.name.padEnd(names)}  ${" ".repeat(start)}${(row.uncovered ? "░" : "█").repeat(Math.max(1, scale(row.endMs) - start))}`
    }),
    ...rows.flatMap(({ lane, machine }) => machine ? [`machine of ${lane}: ${[`${machine.cpus} CPUs`, machine.model, `counted in ${machine.cpuMs} ms`, machine.location, machine.size, `started from ${machine.from}`].filter(Boolean).join(", ")}`] : []),
    ...(covered.length ? [`${covered.length} operations under ${leastMs / 1000} s: ${sum(covered)} s together`] : []),
    `total ${(totalMs / 1000).toFixed(2)} s, not covered: ${(uncoveredMs / 1000).toFixed(2)} s${gaps ? ` (${gaps} gaps under ${leastMs / 1000} s not drawn)` : ""}`].join("\n")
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
