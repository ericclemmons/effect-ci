/** `ci profile`: where a host run's wall clock went, from its Workflow events
 * (`/runs/<id>/events`). One row per phase: the checkout, the plan, and each
 * check, split into its preparation (every command before its last: the
 * Container's start, clone and install) and its own command (the last). */
import { ImageBuilds, imageStageOf, newImage } from "@effect-ci/app/image-build"
import { installEnd } from "@effect-ci/app/run-steps"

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

/** By check: when its command began, where its install ran in the same launch before it. */
export const installEnds = (events: ReadonlyArray<RunEvent>): ReadonlyMap<string, number> => new Map(events.flatMap(({ stepName, output }) => {
  const check = /^(?:[^:["]+:)?check:"((?:[^"\\]|\\.)*)"/.exec(stepName ?? "")?.[1], end = check === undefined ? undefined : installEnd(output)
  return end === undefined ? [] : [[JSON.parse(`"${check}"`) as string, end] as const]
}))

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
  const planned: Phase[] = [], installed = installEnds(events)
  for (const [job, commands] of jobs) {
    const indexes = [...commands.keys()].sort((a, b) => a - b)
    const whole = span(indexes.flatMap(index => commands.get(index)!))!
    const last = span(commands.get(indexes.at(-1)!)!)!, own = { start: Math.min(last.end, Math.max(last.start, installed.get(job) ?? 0)), end: last.end }
    // The plan is the project's workflow: its commands are all its own.
    const plan = job === "project workflow"
    planned.push({ name: plan ? "plan" : job, startS: seconds(whole.start - t0),
      prepareS: plan ? 0 : seconds(own.start - whole.start), runS: seconds((plan ? whole : own).end - (plan ? whole : own).start),
      endS: seconds(whole.end - t0) })
  }
  planned.sort((a, b) => (a.name === "plan" ? -1 : b.name === "plan" ? 1 : a.startS - b.startS || a.endS - b.endS))
  return { runId, totalS: seconds(t1 - t0), phases: [...phases, ...planned] }
}

import type { PushTimes } from "./push-times.ts"

/** Where a call's time is spent (packages/cloudflare/src/setup-times.ts). */
export type Where = "mac" | "network" | "worker" | "step.do" | "exec" | "workflow"

export interface TimelineRow {
  /** `push`: what the host did for the push itself, beside its runs. */
  readonly runId: string
  /** A check, or `run` for what the host does for the whole run. */
  readonly lane: string
  readonly where: Where
  /** The real call. */
  readonly name: string
  readonly startMs: number
  readonly endMs: number
  /** What the host found out about the machine: CPUs, model, a fixed count's time, where, size, started from what. */
  readonly machine?: Readonly<Record<string, string | number>>
  /** No span says what happened in this time. */
  readonly uncovered?: true
  /** The rows after it with `inside` say what it did, so it covers none of its own time. */
  readonly split?: true
  readonly inside?: true
  readonly script?: TimelineScript
}
/** What a row's command runs. */
export interface TimelineScript { readonly text: string; readonly file?: string; readonly parts?: ReadonlyArray<{ readonly name: string; readonly startMs?: number; readonly endMs?: number }> }
/** `of`, its times from `from`. */
export const scriptFrom = (of: unknown, from: number): TimelineScript | undefined => {
  const text = field(of, "text"), file = field(of, "file"), parts = field(of, "parts")
  return typeof text !== "string" ? undefined : { text, ...(typeof file === "string" ? { file } : {}), ...(Array.isArray(parts) ? { parts: (parts as ReadonlyArray<unknown>).flatMap(part => {
    const [name, start, end] = ["name", "start", "end"].map(key => field(part, key))
    return typeof name !== "string" ? [] : [{ name, ...(typeof start === "number" && typeof end === "number" ? { startMs: Math.round(start - from), endMs: Math.round(end - from) } : {}) }]
  }) } : {}) }
}
/** CI, from when the host had the code; without `push`, from when the first run's Workflow is created. */
export interface Timeline {
  /** A run on this machine. */
  readonly local?: true
  /** Some steps of it, from their first call. */
  readonly only?: true
  /** Before it, in negative time. */
  readonly push?: { readonly hostOnly?: true; readonly totalMs: number; readonly uncoveredMs: number; readonly rows: ReadonlyArray<TimelineRow> }
  readonly runs: ReadonlyArray<string>; readonly totalMs: number; readonly uncoveredMs: number; readonly rows: ReadonlyArray<TimelineRow> }

/** The call a Workflow step is, and whose. An unknown step keeps its own name. */
const stepOf = (stepName: string, lines: ReadonlyMap<string, string>): Pick<TimelineRow, "lane" | "where" | "name"> => {
  // In a project's own image its label comes first.
  const plain = stepName.replace(/-\d+$/, "").replace(/^[^:["]+:(?=(?:command|file):\[|(?:slot|start|check|pause|waits):")/, "")
  const laneOf = (job: string) => { const lane = JSON.parse(`"${job}"`) as string; return lane === "project workflow" ? "plan" : lane }
  const command = /^(command:\["((?:[^"\\]|\\.)*)",(\d+)\](?:#\d+)?):(.+)$/.exec(plain)
  if (command) {
    const [, at, job, index, part] = command
    return part === "result" ? { lane: laneOf(job!), where: "exec", name: lines.get(at!) ?? `command ${index}` } : { lane: laneOf(job!), where: "step.do", name: `command ${index}: ${part}` }
  }
  const file = /^file:\["((?:[^"\\]|\\.)*)",(\d+),"(\w+)"\]$/.exec(plain)
  if (file) return { lane: laneOf(file[1]!), where: "step.do", name: `${file[3]} file ${file[2]}` }
  const own = /^(slot|start|check|pause):"((?:[^"\\]|\\.)*)"(?:#\d+)?(:granted)?$/.exec(plain)
  if (own) return { lane: laneOf(own[2]!), where: own[3] ? "workflow" : "step.do", name: own[3] ? "waitForEvent: slot" : own[1]! }
  const waits = /^waits:"((?:[^"\\]|\\.)*)":/.exec(plain)
  if (waits) return { lane: laneOf(waits[1]!), where: "workflow", name: "waitForEvent: the same check in another run" }
  const machine = /^(.+):(checkpoint-.+|restore)$/.exec(plain)
  if (machine) return { lane: laneOf(machine[1]!), where: "step.do", name: machine[2]! }
  const approval = /^approval:(request:|held:|unclear:|answered:)?([^:]+):.+$/.exec(plain)
  if (approval) return { lane: laneOf(approval[2]!), where: approval[1] ? "step.do" : "workflow", name: approval[1] ? `approval:${approval[1].slice(0, -1)}` : "waitForEvent: approval" }
  return { lane: "run", where: "step.do", name: plain }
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

const wheres: ReadonlySet<unknown> = new Set<Where>(["mac", "network", "worker", "step.do", "exec", "workflow"])
const field = (value: unknown, name: string): unknown => typeof value === "object" && value !== null ? (value as Record<string, unknown>)[name] : undefined

/** Every call of a push's runs with its time: their Workflows' steps, and what their Containers say they did.
 * A step the Container accounts for is replaced by those calls, and what they leave over is uncovered:
 * a check's first file read waits for its whole setup and checkout, and is no slow read. */
export const timelineOf = (given: ReadonlyArray<{ readonly id: string; readonly events: ReadonlyArray<RunEvent> }>, push?: PushTimes, ciMs = 0): Timeline => {
  const runs = given.filter(run => run.events.length).map(({ id, events }) => {
    const times = events.map(event => event.timestamp)
    return { id, events, from: Math.min(...times), to: Math.max(...times) }
  }).sort((a, b) => a.from - b.from)
  if (!runs.length && !push) return { runs: [], totalMs: 0, uncoveredMs: 0, rows: [] }
  const t0 = push?.stored ?? runs[0]!.from
  const pushed = (push?.calls ?? []).map((call): TimelineRow => ({ runId: "push", lane: call.where === "mac" ? "git" : "host", ...call }))
  const before = pushed.filter(row => row.startMs < 0), answering = pushed.filter(row => row.startMs >= 0)
  const totalMs = Math.max(push ? ciMs : 0, ...runs.map(run => run.to - t0), ...answering.map(row => row.endMs))
  const rows: TimelineRow[] = [...answering]
  let ended = t0
  for (const { id: runId, events, from, to } of runs) {
    const started = new Map<string, number>(), lines = new Map<string, string>()
    const steps: TimelineRow[] = [], parts: TimelineRow[] = [], insides: TimelineRow[] = [], installs: TimelineRow[] = []
    // The check's end says whether its install started, or the image had everything.
    const ready = new Set(events.flatMap(({ stepName, output }) =>
      stepName?.includes("check:") && field(output, "dependencies") === "ready" ? [stepOf(stepName, lines).lane] : []))
    for (const { stepName, output } of events) {
      const line = field(output, "exec"), at = /^(.+):launch-\d+$/.exec(stepName ?? "")?.[1]
      if (at && typeof line === "string") lines.set(at, line)
    }
    const at = (type: string) => events.find(event => event.type === type)?.timestamp
    const queued = at("workflow_queued"), begun = at("workflow_running") ?? at("workflow_started")
    if (queued !== undefined && begun !== undefined) steps.push({ runId, lane: "run", where: "workflow", name: "workflow.create → started", startMs: queued - t0, endMs: begun - t0 })
    // The project's own image, by its stages: the many steps in them say no more.
    const images = new ImageBuilds()
    for (const event of events) images.saw(event)
    for (const { stage, name, start, end = to } of images.take()?.stages ?? []) steps.push({ runId, lane: newImage, where: stage === "ready" ? "step.do" : "exec", name, startMs: start - t0, endMs: end - t0 })
    for (const { type, stepName, timestamp, output } of events) {
      if (!stepName || imageStageOf(stepName)) continue
      if (/^(step|wait|sleep)_started$/.test(type)) { if (!started.has(stepName)) started.set(stepName, timestamp) }
      else if (/^(step|wait|sleep)_(completed|failed|errored|timed_out)$/.test(type)) {
        const step = stepOf(stepName, lines), spans = field(output, "spans")
        steps.push({ runId, ...step, startMs: (started.get(stepName) ?? timestamp) - t0, endMs: timestamp - t0 })
        for (const span of Array.isArray(spans) ? spans as ReadonlyArray<unknown> : []) {
          const script = scriptFrom(field(span, "script"), t0), task = field(span, "task"), [id, result] = [field(task, "id"), field(task, "result")]
          const [called, where, start, end, machine] = ["name", "where", "start", "end", "machine"].map(name => field(span, name))
          const name = typeof id === "string" && typeof called === "string" ? `${id}${result === "passed" ? "" : ` ${result}`}  ${called}` : called
          if (field(span, "install") === true && typeof name === "string" && typeof start === "number" && typeof end === "number")
            installs.push({ runId, lane: step.lane, where: "exec", name: ready.has(step.lane) ? "dependencies ready" : name, startMs: Math.max(from, start) - t0, endMs: Math.min(to, end) - t0 })
          else if (typeof name === "string" && wheres.has(where) && typeof start === "number" && typeof end === "number")
            (/^check:/.test(stepName) ? insides : parts).push({ runId, lane: step.lane, where: where as Where, name, startMs: Math.max(from, start) - t0, endMs: Math.min(to, end) - t0,
              ...(script ? { script } : {}), ...(typeof machine === "object" && machine !== null ? { machine: machine as Readonly<Record<string, string | number>> } : {}) })
        }
      }
    }
    // One launch ran both: the check's own command began after its install.
    for (const [index, step] of steps.entries()) {
      const install = installs.find(row => row.lane === step.lane && step.where === "exec" && step.startMs < row.endMs && row.endMs < step.endMs)
      if (install) steps[index] = { ...step, startMs: install.endMs }
    }
    steps.push(...installs)
    // A command's own run is never the Container's preparation, however far apart the two clocks are.
    const known = steps.filter(step => step.where === "exec" || !parts.some(part => part.lane === step.lane && part.startMs < step.endMs && part.endMs > step.startMs)).concat(parts)
    for (const [index, row] of known.entries()) {
      const inside = row.where === "exec" && row.name.startsWith("ci run ") ? insides.filter(part => part.lane === row.lane && part.startMs < row.endMs && part.endMs > row.startMs) : []
      if (!inside.length) continue
      known[index] = { ...row, split: true }
      known.push(...inside.map(part => ({ ...part, inside: true as const, startMs: Math.max(row.startMs, part.startMs), endMs: Math.min(row.endMs, part.endMs) })))
    }
    // Measuring a machine runs beside its work, so it covers nothing.
    // A check's own gaps, from its first call to its last; then the run's, where no check was there.
    const gaps: TimelineRow[] = []
    const uncovered = { runId, where: "workflow", name: "not covered", uncovered: true } as const
    for (const lane of new Set(known.map(row => row.lane).filter(lane => lane !== "run"))) {
      const own = known.filter(row => row.lane === lane && !row.machine)
      if (own.length) gaps.push(...gapsIn(own.filter(row => !row.split), Math.min(...own.map(row => row.startMs)), Math.max(...own.map(row => row.endMs))).map(gap => ({ ...uncovered, lane, ...gap })))
    }
    gaps.push(...gapsIn([...known.filter(row => !row.machine), ...gaps, ...answering], Math.min(from, ended) - t0, to - t0).map(gap => ({ ...uncovered, lane: "run", ...gap })))
    // The host's own work between two runs is the next one's gap.
    ended = Math.max(ended, to)
    rows.push(...[...known, ...gaps].sort(inOrder))
  }
  const covering = (row: TimelineRow) => !row.uncovered && !row.machine && !row.split
  const total = (gaps: ReadonlyArray<Interval>) => gaps.reduce((sum, gap) => sum + gap.endMs - gap.startMs, 0)
  const notCovered = (gaps: ReadonlyArray<Interval>) => gaps.map((gap): TimelineRow => ({ runId: "push", lane: "host", where: "worker", name: "not covered", uncovered: true, ...gap }))
  const uncoveredMs = total(gapsIn(rows.filter(covering), 0, totalMs))
  if (!push) return { runs: runs.map(run => run.id), totalMs, uncoveredMs, rows }
  // What no run accounts for before the first one starts is in that run; after the last one it is the push's.
  rows.push(...notCovered(gapsIn(runs.length ? [{ startMs: 0, endMs: Math.max(...runs.map(run => run.to)) - t0 }, ...answering] : answering, 0, totalMs)))
  const began = Math.min(0, ...before.map(row => row.startMs)), pushGaps = gapsIn(before, began, 0)
  return { push: { ...(push.hostOnly ? { hostOnly: true } : {}), totalMs: -began, uncoveredMs: total(pushGaps), rows: [...before, ...notCovered(pushGaps)].sort(inOrder) },
    runs: runs.map(run => run.id), totalMs, uncoveredMs, rows: [...rows.filter(row => row.runId === "push").sort(inOrder), ...rows.filter(row => row.runId !== "push")] }
}
/** The calls of these steps alone, from the first one, in the run where they took longest. */
export const onlyOf = (timeline: Timeline, lanes: ReadonlySet<string>): Timeline => {
  const own = timeline.rows.filter(row => lanes.has(row.lane) && !row.uncovered)
  const spans = timeline.runs.map(runId => { const rows = own.filter(row => row.runId === runId); return { runId, rows, from: Math.min(...rows.map(row => row.startMs)), to: Math.max(...rows.map(row => row.endMs)) } }).filter(({ rows }) => rows.length)
  if (!spans.length) return { ...(timeline.local ? { local: true } : {}), only: true, runs: [], totalMs: 0, uncoveredMs: 0, rows: [] }
  const { runId, rows, from, to } = spans.reduce((a, b) => b.to - b.from > a.to - a.from ? b : a)
  const gaps = gapsIn(rows.filter(row => !row.machine && !row.split), from, to)
  const all = [...rows, ...gaps.map((gap): TimelineRow => ({ runId, lane: [...lanes][0]!, where: "workflow", name: "not covered", uncovered: true, ...gap }))].sort(inOrder)
  return { ...(timeline.local ? { local: true } : {}), only: true, runs: [runId], totalMs: to - from, uncoveredMs: gaps.reduce((sum, gap) => sum + gap.endMs - gap.startMs, 0),
    rows: all.map(row => ({ ...row, startMs: row.startMs - from, endMs: row.endMs - from, ...(row.script?.parts ? { script: { ...row.script, parts: row.script.parts.map(part => part.startMs === undefined ? part : { ...part, startMs: part.startMs - from, endMs: part.endMs! - from }) } } : {}) })) }
}
/** A split row first, then what is inside it. */
const inOrder = (a: TimelineRow, b: TimelineRow) => a.startMs - b.startMs || Number(!!b.split) - Number(!!a.split) || a.endMs - b.endMs

/** 256-colour codes. The label says the same without them. */
const colours: Record<Where, number> = { mac: 214, network: 245, worker: 33, "step.do": 37, exec: 208, workflow: 245 }

/** The push, then its runs, as a waterfall, a bar for each call. Those under `leastMs` are counted, not drawn. */
export const renderTimeline = ({ local, only, push, runs, totalMs, uncoveredMs, rows }: Timeline, { colour = false, leastMs = 100, width = 40 } = {}): string => {
  const shown = [...push?.rows ?? [], ...rows].filter(row => row.endMs - row.startMs >= leastMs)
  const s = (ms: number) => `${(ms / 1000).toFixed(2)}`.padStart(7)
  // On this machine it is a command of the project, or effect-ci's own work.
  const labelOf = (row: TimelineRow) => row.uncovered ? "" : local && row.where === "mac" ? "effect-ci" : row.where, labels = local ? 9 : 8
  const cut = (text: string, most = 60) => text.length > most ? `${text.slice(0, most - 1)}…` : text
  const nameOf = (row: TimelineRow) => `${row.inside ? "  " : ""}${cut(row.name)}`
  const partsOf = (row: TimelineRow) => (row.script?.parts ?? []).map(part => ({ ...part, shown: `${row.inside ? "  " : ""}  ${cut(part.name, 40)}` }))
  const lanes = Math.max(3, ...shown.map(row => row.lane.length)), names = Math.max(4, ...shown.flatMap(row => [nameOf(row), ...partsOf(row).map(part => part.shown)]).map(name => name.length))
  const paint = (row: TimelineRow, text: string) => colour && !row.uncovered ? `\x1b[38;5;${colours[row.where]}m${text}\x1b[39m` : text
  const table = (title: string, own: ReadonlyArray<TimelineRow>, from: number, lengthMs: number) => {
    const scale = (ms: number) => Math.round((ms - from) / Math.max(1, lengthMs) * width)
    const small = own.filter(row => row.endMs - row.startMs < leastMs), covered = small.filter(row => !row.uncovered), gaps = small.length - covered.length
    return ["", title, `${"start".padStart(7)} ${"time".padStart(7)}`,
      ...own.filter(row => shown.includes(row)).flatMap(row => {
        const bar = (startMs: number, endMs: number) => { const start = Math.min(scale(startMs), width - 1); return `${" ".repeat(start)}${paint(row, (row.uncovered || row.split ? "░" : "█").repeat(Math.max(1, scale(endMs) - start)))}` }
        const line = (time: string, lane: string, label: string, name: string, drawn: string) => `${time.padEnd(15)}  ${lane.padEnd(lanes)}  ${paint(row, label.padEnd(labels))}  ${name.padEnd(names)}  ${drawn}`.trimEnd()
        const { script } = row
        return [line(`${s(row.startMs)} ${s(row.endMs - row.startMs)}`, row.lane, labelOf(row), nameOf(row), bar(row.startMs, row.endMs)),
          // What the command runs, and where that is written.
          ...(script?.file ? [line("", "", "", `${row.inside ? "  " : ""}  ${cut(`${script.file}: ${script.text.split("\n")[0]}`)}`, "")] : []),
          ...partsOf(row).map(({ shown, startMs, endMs }) => startMs === undefined || endMs === undefined ? line("", "", "", shown, "") : line(`${s(startMs)} ${s(endMs - startMs)}`, "", "", shown, bar(startMs, endMs)))]
      }),
      ...(small.length ? [`not drawn, each under ${leastMs / 1000} s: ${[covered.length && `${covered.length} call${covered.length === 1 ? "" : "s"}`, gaps && `${gaps} gap${gaps === 1 ? "" : "s"}`].filter(Boolean).join(", ")}`] : []),
      ...own.flatMap(({ lane, machine }) => machine ? [`machine of ${lane}: ${[`${machine.cpus} CPUs`, machine.model, `counted in ${machine.cpuMs} ms`, machine.location, machine.size, `started from ${machine.from}`].filter(Boolean).join(", ")}`] : [])]
  }
  const answering = rows.filter(row => row.runId === "push")
  return [`In seconds. ${push ? "0 = the code is stored on the host. PUSH is before it, CI after it." : only ? "0 = the first of these calls." : local ? "0 = ci started." : "0 = the first run's Workflow is created. The push before it isn't in here: only this checkout's last ci push is timed."}`,
    ...(push ? [...table("PUSH", push.rows, -push.totalMs, push.totalMs), `PUSH total: ${(push.totalMs / 1000).toFixed(2)} s, not covered: ${(push.uncoveredMs / 1000).toFixed(2)} s`,
      ...(push.hostOnly ? ["This is the host's part of the push. Git's own isn't measured when it runs a hook or a trace of yours."] : [])] : []),
    ...(answering.length ? table("CI, the host for the push itself", answering, 0, totalMs) : []),
    ...runs.flatMap(runId => table(`run ${runId}`, rows.filter(row => row.runId === runId), 0, totalMs)),
    "", `${only ? "Total" : "CI total"}: ${(totalMs / 1000).toFixed(2)} s, not covered: ${(uncoveredMs / 1000).toFixed(2)} s`].join("\n")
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
