/** `ci profile --format=otlp`: a run as OpenTelemetry's own OTLP JSON, for any trace viewer. Names, times and reasons only. */
import { createHash } from "node:crypto"
import type { RunEvent, Timeline, TimelineRow } from "./profile.ts"
import type { EndedRun, StepTime } from "./run-record.ts"
import { whyText } from "./waterfall.ts"

type Value = string | number | boolean | undefined
const attributes = (values: Readonly<Record<string, Value>>) => Object.entries(values).flatMap(([key, value]) => value === undefined ? [] : [{ key, value:
  typeof value === "string" ? { stringValue: value } : typeof value === "boolean" ? { boolValue: value } : { intValue: String(value) } }])
const hex = (text: string, length: number) => createHash("sha256").update(text).digest("hex").slice(0, length)

/** OpenTelemetry's names for how a task ended. One that hasn't ended has none. */
const results: Partial<Record<StepTime["status"], string>> = { ran: "success", reused: "success", failed: "failure", skipped: "skip", cancelled: "cancellation" }

/** A host's run without an end may be between two checks: none is running, and nothing failed yet. */
export const stillGoing = (found: ReadonlyArray<{ readonly events: ReadonlyArray<RunEvent> }>) => found.some(({ events }) => !events.some(({ type }) => /^workflow_(completed|errored|terminated)$/.test(type)))

/** `began`: when the run's 0 is, in ms since 1970. `only`: these steps, and none of the run's other calls. */
export const otlpOf = (run: EndedRun, timeline: Timeline, { began, name, revision, version, only, going = false }: { readonly began: number; readonly name: string; readonly revision?: string | undefined; readonly version?: string | undefined; readonly only?: ReadonlySet<string> | undefined; /** It has no result yet. */ readonly going?: boolean }) => {
  // The same run always gives the same ids.
  const seed = run.id ?? `${revision} ${began}`, traceId = hex(seed, 32)
  const nanos = (ms: number) => String(BigInt(Math.round(began + ms)) * 1_000_000n), idOf = (path: string) => hex(`${seed}\n${path}`, 16)
  const spans: Array<object> = []
  const add = (path: string, parent: string | undefined, name: string, startMs: number, endMs: number, values: Readonly<Record<string, Value>> = {}, more: object = {}) => {
    spans.push({ traceId, spanId: idOf(path), ...(parent === undefined ? {} : { parentSpanId: idOf(parent) }), name, kind: 1, startTimeUnixNano: nanos(startMs), endTimeUnixNano: nanos(Math.max(startMs, endMs)), attributes: attributes(values), ...more })
    return path
  }
  const ended = (ok: boolean) => ({ status: { code: ok ? 1 : 2 } })

  const push = only ? undefined : timeline.push, unfinished = going || run.steps.some(step => step.status === "running" || step.status === "waiting")
  const root = add("run", undefined, name, push ? -push.totalMs : 0, run.totalMs, { "cicd.pipeline.run.id": run.id, "cicd.pipeline.result": unfinished ? undefined : run.ok ? "success" : "failure", "vcs.ref.head.revision": revision }, unfinished ? {} : ended(run.ok))
  if (push) add("push", root, "push", -push.totalMs, 0)

  const rows = [...push?.rows ?? [], ...timeline.rows].filter(row => !row.uncovered && (!only || only.has(row.lane)))
  const steps = run.steps.filter(step => !only || only.has(step.id)), known = new Set(steps.map(step => step.id))
  for (const step of steps) {
    // A reused one took only effect-ci's own calls that found out. Without any, and for one that never started: no time, at the run's start.
    const own = step.startMs === undefined ? rows.filter(row => row.lane === step.id) : [], result = results[step.status]
    const startMs = step.startMs ?? (own.length ? Math.min(...own.map(row => row.startMs)) : 0), endMs = step.startMs === undefined ? Math.max(startMs, ...own.map(row => row.endMs)) : startMs + (step.durationMs ?? 0)
    add(`step ${step.id}`, root, step.title ?? step.id, startMs, endMs, {
      "cicd.pipeline.task.name": step.id, "cicd.pipeline.task.run.result": result, "effect_ci.status": step.status, "effect_ci.reused": step.status === "reused",
      "effect_ci.why": whyText(step.why) ?? (step.status === "reused" ? "nothing it reads changed" : undefined), "effect_ci.reused.commit": step.commit, "effect_ci.reused.run": step.from,
      "effect_ci.tasks.reused": step.tasks?.reused, "effect_ci.tasks.total": step.tasks?.total,
    }, {
      ...(step.needs?.some(need => known.has(need)) ? { links: step.needs.filter(need => known.has(need)).map(need => ({ traceId, spanId: idOf(`step ${need}`), attributes: attributes({ "effect_ci.link": "needs" }) })) } : {}),
      ...(result === "success" ? ended(true) : result === "failure" ? ended(false) : {}),
    })
  }

  // What the host does for a run beside its checks, such as the plan: one span over its calls.
  const others = new Map<string, TimelineRow[]>()
  for (const row of rows) if (!known.has(row.lane) && row.lane !== "run" && row.lane !== "ci" && row.runId !== "push") others.set(row.lane, [...others.get(row.lane) ?? [], row])
  for (const [lane, own] of others) add(`step ${lane}`, root, lane, Math.min(...own.map(row => row.startMs)), Math.max(...own.map(row => row.endMs)))
  rows.forEach((row, at) => {
    const around = row.inside ? rows.findIndex(other => other.split && other.runId === row.runId && other.lane === row.lane && other.startMs <= row.startMs && other.endMs >= row.endMs) : -1
    const parent = around >= 0 ? `call ${around}` : row.runId === "push" ? row.startMs < 0 && push ? "push" : root : known.has(row.lane) || others.has(row.lane) ? `step ${row.lane}` : root
    const call = add(`call ${at}`, parent, row.name, row.startMs, row.endMs, { "effect_ci.where": row.where, "code.file.path": row.script?.file, "effect_ci.script": row.script?.text })
    row.script?.parts?.forEach((part, index) => { if (part.startMs !== undefined && part.endMs !== undefined) add(`${call} ${index}`, call, part.name, part.startMs, part.endMs) })
  })
  return { resourceSpans: [{ resource: { attributes: attributes({ "service.name": "effect-ci", "service.version": version }) }, scopeSpans: [{ scope: { name: "effect-ci", ...(version ? { version } : {}) }, spans }] }] }
}
