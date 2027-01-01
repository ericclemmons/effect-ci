import type * as CI from "@effect-ci/ci"
import * as CIInternal from "@effect-ci/ci/internal"
import { ensureCacheDirectory } from "@effect-ci/ci/trace"
import type { HostStep } from "@effect-ci/app/run-steps"
import { randomUUID } from "node:crypto"
import { readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { Timeline, TimelineRow, TimelineScript, Where } from "./profile.ts"

/** Why a step ran. Undefined where nothing knows for certain. */
export type StepWhy = Exclude<CIInternal.Why, { readonly reason: "no-earlier-pass" }>
  /** `no-earlier-pass`: a host knows of no pass it may reuse. */
  | { readonly reason: "first-run" | "failed-before" | "forced" | "no-earlier-pass" | "asks-approval" }
  /** On a host, one file that came or went. */
  | { readonly reason: "inputs-changed"; readonly files: ReadonlyArray<string>; readonly fileCount?: number; readonly is: "new" | "gone" }
  /** A newer commit stopped its last run, on commit `name`. */
  | { readonly reason: "superseded"; readonly name: string }
  /** Reused: no file changed since `commit`; it ran on this very commit; nothing it read changed; a person approved the same before. */
  | { readonly reason: "commit-id-only" | "same-commit" | "inputs-unchanged" | "previously-approved" }
  /** It didn't run: this step it needs failed. */
  | { readonly reason: "waits-for"; readonly step: string }
  /** The host's own version. */
  | { readonly reason: "setting-changed"; readonly name: string; readonly from: string; readonly to: string }
  /** The host cancelled it, in its words: `1a2b3c4 landed later`. */
  | { readonly reason: "replaced"; readonly name: string }

export interface StepTime {
  readonly id: string
  /** An approval's question. */
  readonly title?: string
  /** The answer was no. */
  readonly rejected?: true
  readonly status: "ran" | "reused" | "failed" | "skipped" | "cancelled" | "waiting" | "running"
  /** From when `ci` started. Absent for a step that never started. */
  readonly startMs?: number
  readonly durationMs?: number
  /** On a host, before its own command: waiting for a free Container, then starting it, the checkout and the install. */
  readonly waitMs?: number
  readonly machineMs?: number
  /** It ran no command and was done at once: a checkout, or a step that only names others. */
  readonly quiet?: true
  /** It did nothing but check out. However long that took, it isn't a step that ran: no count has it. */
  readonly checkout?: true
  readonly why?: StepWhy
  /** It passed, and why its pass can't be reused. */
  readonly notKept?: string
  /** The Vite+ tasks it ran, when Vite+ reused some of them. */
  readonly tasks?: { readonly reused: number; readonly total: number }
  /** On a host: what its commands ran on. */
  readonly machine?: string
  /** No step of the project's: the host built its image. No count has it. */
  readonly image?: true
  readonly needs?: ReadonlyArray<string>
  /** Reused: the run that did the work, and how long it took then. */
  readonly from?: string
  /** Reused on a host: the commit that run was of. */
  readonly commit?: string
  readonly thenMs?: number
}

/** A run that ended, here or on a host: names and times only. */
export interface EndedRun {
  /** Absent when nothing ran and the host names no earlier run. */
  readonly id?: string
  readonly ok: boolean
  /** CI's own time. On a host, from when it had the code. */
  readonly totalMs: number
  readonly host?: { readonly url?: string; readonly pushMs?: number; readonly containers?: number
    /** Nothing ran: this earlier run, or what the queue already checked, answered. */
    readonly earlier?: true
    /** That run's commit, when only the commit id changed since. */
    readonly commit?: string
    /** In the host's words, where it isn't that nothing they read changed. */
    readonly why?: string
    /** Its checks were left to a newer commit: not a pass, and nothing failed. */
    readonly superseded?: boolean
    /** The host didn't say what its checks did: never the same as "none ran". */
    readonly unsaid?: true }
  readonly steps: ReadonlyArray<StepTime>
  /** Each call's step; none for what `ci` did for the whole run. */
  readonly calls: ReadonlyArray<{ readonly step?: string; readonly name: string; readonly startMs: number; readonly endMs: number
    /** On a host: where the time is spent. */
    readonly where?: Where
    /** What a command of the project runs. */
    readonly script?: TimelineScript }>
}

/** One local run, kept for `ci profile`. */
export interface RunRecord extends EndedRun {
  readonly version: 1
  readonly id: string
  readonly at: number
  /** What was asked for: `ci run build`. */
  readonly command: string
  /** Steps that `ci.ts` exports under another name than their own. */
  readonly names?: Readonly<Record<string, string>>
}

/** The step called `name`, by its own name or its export's. */
export const stepNamed = (run: Pick<RunRecord, "steps" | "names">, name: string): StepTime | undefined => {
  const of = (id: string | undefined) => run.steps.find(step => step.id === id)
  return of(name) ?? of(Object.hasOwn(run.names ?? {}, name) ? run.names![name] : undefined)
}

/** This step and all it needed. */
export const neededBy = (run: Pick<EndedRun, "steps">, id: string): ReadonlySet<string> => {
  const found = new Set([id])
  for (const each of found) for (const needed of run.steps.find(step => step.id === each)?.needs ?? []) found.add(needed)
  return found
}

const open = (status: StepTime["status"]) => status === "running" || status === "waiting"
/** The checks of a push, from when the host had the code. One not over yet has its time until `ended`. */
export const hostSteps = (steps: ReadonlyArray<HostStep>, stored: number, ended?: number): ReadonlyArray<StepTime> => steps.map(({ id, status, start, end, own, waitMs, needs, waitsFor, why, because, commit, rejected, image, machine }) => {
  const durationMs = start === undefined ? undefined : Math.max(0, (end ?? (open(status) ? ended : undefined) ?? start) - start), before = start === undefined || own === undefined ? 0 : Math.max(0, own - start - (waitMs ?? 0))
  return { id, status, ...(image ? { image: true as const } : {}), ...(machine ? { machine } : {}), ...(rejected ? { rejected } : {}), ...(start === undefined ? {} : { startMs: Math.max(0, start - stored), durationMs: durationMs! }), ...(waitMs ? { waitMs } : {}), ...(before ? { machineMs: before } : {}), ...(needs ? { needs } : {}), ...(commit ? { commit } : {}),
    ...(waitsFor ? { why: { reason: "waits-for" as const, step: waitsFor } } : why ? { why: { reason: "replaced" as const, name: why } } : because ? { why: because as StepWhy } : {}) }
})

const kept = 20
const folder = (root: string) => ensureCacheDirectory(root, "runs")
const files = (root: string) => readdirSync(folder(root)).filter(name => name.endsWith(".json")).sort()

/** The last runs here, newest first. */
export const localRuns = (root: string): ReadonlyArray<RunRecord> => {
  try {
    return files(root).reverse().flatMap(name => {
      try { const run = JSON.parse(readFileSync(join(folder(root), name), "utf8")) as RunRecord; return run.version === 1 ? [run] : [] } catch { return [] }
    })
  } catch { return [] }
}

const keepRun = (root: string, run: RunRecord) => {
  const path = join(folder(root), `${run.at}-${run.id}.json`)
  writeFileSync(`${path}.tmp`, JSON.stringify(run))
  renameSync(`${path}.tmp`, path)
  for (const name of files(root).slice(0, -kept)) rmSync(join(folder(root), name), { force: true })
}

const reusedStatuses: ReadonlySet<string> = new Set(["reused", "verified"])

/** Follows a run of the CLI's own process. */
export const followRun = (command: string, forced: boolean) => {
  const began = performance.timeOrigin, since = (at: number) => Math.max(0, Math.round(at - began))
  const statuses = new Map<string, { status: CI.PlanNode["status"]; queued?: number; started?: number; ended?: number }>()
  const calls: Array<RunRecord["calls"][number]> = [], whys = new Map<string, CIInternal.Why>(), notKept = new Map<string, string>()
  CIInternal.recordCalls(line => {
    const [name, start, end, step, script, task] = JSON.parse(line) as [string, number, number, string?, CIInternal.CallScript?, CIInternal.CallTask?]
    // Its step says so already.
    if (task?.result === "reused" || task?.result === "not run") return
    calls.push({ ...(step === undefined ? {} : { step }), name, startMs: since(start), endMs: since(end), ...(script ? { script: { ...script,
      ...(script.parts ? { parts: script.parts.map(part => ({ name: part.name, ...(part.start === undefined ? {} : { startMs: since(part.start), endMs: since(part.end!) }) })) } : {}) } } : {}) })
  })
  // What decided first: a later part of the same step may differ in something else. Its count comes when it has passed.
  CIInternal.recordWhys((step, why) => { const known = whys.get(step); if (!known || known.reason === "no-earlier-pass" || known.reason === "inputs-changed" && why.reason === known.reason && why.files[0] === known.files[0]) whys.set(step, why) })
  CIInternal.recordNotKepts((step, reason) => { if (!notKept.has(step)) notKept.set(step, reason) })
  // Only here: the host's own list has it from effect-ci.ts.
  calls.push({ name: "node: load ci", startMs: 0, endMs: since(Date.now()) })
  return {
    event: (event: CI.RuntimeEvent) => {
      if (event.type !== "step.status") return
      const at = Date.parse(event.timestamp), step = statuses.get(event.stepId) ?? { status: event.status }
      step.status = event.status
      if (event.status === "queued") step.queued ??= at
      if (event.status === "running") step.started ??= at
      else if (event.status !== "planned" && event.status !== "queued") step.ended = at
      statuses.set(event.stepId, step)
    },
    /** The run as it ended. Kept for the next one, and for `ci profile`. */
    end: (root: string, plan: CI.WorkflowPlan, ok: boolean, waiting?: string, keep = true, names: Readonly<Record<string, string>> = {}): RunRecord => {
      const earlier = localRuns(root), id = `r-${randomUUID().slice(0, 8)}`
      const status = (node: CI.PlanNode) => statuses.get(node.id)?.status ?? node.status
      const asks = (node: CI.PlanNode) => { const own = node.kind === "approval" ? node.approvals?.at(-1) : undefined; return own ? { title: own.title, ...(own.status === "rejected" ? { rejected: true as const } : {}) } : {} }
      const failed = new Set(plan.nodes.filter(node => status(node) === "failed").map(node => node.id))
      const steps = plan.nodes.flatMap((node): ReadonlyArray<StepTime> => {
        const known = statuses.get(node.id), now = status(node), before = [...node.dependencies, ...node.after]
        const silent = !node.commands.length && !node.approvals?.length && node.kind !== "approval"
        // One without a command says it started only when it ends: its own work began once what it needs was there.
        const started = silent && known?.queued !== undefined ? Math.max(known.queued, ...before.flatMap(other => statuses.get(other)?.ended ?? [])) : known?.started
        const time = known?.started === undefined && !node.codeRan || started === undefined ? {} : { startMs: since(started), durationMs: Math.max(0, Math.round((known?.ended ?? Date.now()) - started)) }
        const needs = before.length ? { needs: before } : {}
        if (reusedStatuses.has(now) && !node.codeRan || CIInternal.toolReused(now, node.tasks)) {
          const last = earlier.flatMap(run => run.steps.filter(step => step.id === node.id).map(step => ({ run: run.id, step })))[0]
          const from = last?.step.status === "ran" ? { from: last.run, thenMs: last.step.durationMs } : last?.step.status === "reused" ? { from: last.step.from, thenMs: last.step.thenMs } : {}
          return [{ id: node.id, ...asks(node), status: "reused", why: { reason: node.kind === "approval" ? "previously-approved" : "inputs-unchanged" }, ...needs, ...(from.from === undefined ? {} : { from: from.from, ...(from.thenMs === undefined ? {} : { thenMs: from.thenMs }) }) }]
        }
        if (now === "failed" || now === "warning") return [{ id: node.id, ...asks(node), status: node.id === waiting ? "waiting" : "failed", ...time, ...needs, ...whyOf(node.id) }]
        if (now === "skipped" || now === "planned" || now === "queued" || now === "running") {
          const blocked = [...failed].find(other => reaches(plan, node.id, other))
          if (ok && !blocked) return []
          return [{ id: node.id, status: known?.started === undefined ? "skipped" : "cancelled", ...time, ...needs, ...(blocked ? { why: { reason: "waits-for", step: blocked } } : {}) }]
        }
        // One whose code ran a program itself did more.
        const checkedOut = node.onlyChecksOut && !notKept.has(node.id)
        return [{ id: node.id, ...asks(node), status: "ran", ...time, ...(silent && (time.durationMs ?? 0) < 250 ? { quiet: true } : {}), ...(checkedOut ? { checkout: true } : {}), ...(node.tasks?.reused ? { tasks: { reused: node.tasks.reused, total: node.tasks.total } } : {}), ...(notKept.has(node.id) ? { notKept: shown(notKept.get(node.id)!) } : {}), ...needs, ...(checkedOut ? {} : whyOf(node.id)) }]
      })
      function whyOf(step: string): { readonly why?: StepWhy } {
        const why = whys.get(step)
        if (why?.reason === "always") return { why }
        if (forced) return { why: { reason: "forced" } }
        if (why?.reason !== "no-earlier-pass") return why ? { why } : {}
        const last = earlier.flatMap(run => run.steps.filter(({ id }) => id === step))[0]
        if (last?.status === "failed") return { why: { reason: "failed-before" } }
        if (last?.status === "ran" && last.notKept !== undefined) return last.notKept ? { why: { reason: "not-reusable", name: last.notKept } } : {}
        // Its pass was kept beside this run, so it was kept for other code or settings.
        if (last?.status === "ran" || last?.status === "reused") return { why: { reason: "setting-changed", name: "its code or settings" } }
        // A run that is no longer kept may have had it.
        return last || earlier.length >= kept ? {} : { why: { reason: "first-run" } }
      }
      const own = Object.entries(names).filter(([name, step]) => name !== step && steps.some(({ id }) => id === step))
      const run: RunRecord = { version: 1, id, at: Math.round(began), command, ok, totalMs: since(Date.now()), steps, calls: calls.map(call => ({ ...call, name: shown(call.name) })), ...(own.length ? { names: Object.fromEntries(own) } : {}) }
      if (keep) try { keepRun(root, run) } catch { /* Only for people. */ }
      return run
    },
  }
}

const shown = (name: string) => { const [first = "", ...more] = name.split("\n"); return `${first.slice(0, 200)}${more.length || first.length > 200 ? " …" : ""}` }

const reaches = (plan: CI.WorkflowPlan, from: string, to: string, seen = new Set<string>()): boolean => {
  const node = plan.nodes.find(({ id }) => id === from)
  return !!node && [...node.dependencies, ...node.after].some(next => next === to || !seen.has(next) && (seen.add(next), reaches(plan, next, to, seen)))
}

/** A kept run as `ci profile` draws it: every call, and what none of them covers. */
export const localTimeline = (run: Pick<RunRecord, "id" | "totalMs" | "calls">): Timeline => {
  const rows: TimelineRow[] = run.calls.map(({ step, name, startMs, endMs, script }) => ({ runId: run.id, ...(script ? { script } : {}), lane: step ?? "ci", where: name.startsWith("$ ") ? "exec" : "mac", name, startMs, endMs }))
  const gaps: TimelineRow[] = []
  let at = 0
  for (const { startMs, endMs } of [...rows].sort((a, b) => a.startMs - b.startMs)) {
    if (startMs > at) gaps.push(uncovered(run.id, at, startMs))
    at = Math.max(at, endMs)
  }
  if (run.totalMs > at) gaps.push(uncovered(run.id, at, run.totalMs))
  return { local: true, runs: [run.id], totalMs: run.totalMs, uncoveredMs: gaps.reduce((sum, gap) => sum + gap.endMs - gap.startMs, 0), rows: [...rows, ...gaps].sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs) }
}
const uncovered = (runId: string, startMs: number, endMs: number): TimelineRow => ({ runId, lane: "ci", where: "mac", name: "not covered", uncovered: true, startMs, endMs })

/** A run for a program to read: `ci run --format=json`, and with every call `ci profile --format=json` (packages/cli/README.md). */
export const runJson = (run: EndedRun, detail = false) => {
  const timed = run.steps.filter(step => step.durationMs !== undefined && !step.quiet && !step.checkout && !open(step.status))
  const longest = timed.length ? timed.reduce((a, b) => b.durationMs! > a.durationMs! ? b : a) : undefined
  const reused = run.steps.filter(step => step.status === "reused")
  const steps = run.steps.map(({ id, title, status, rejected, startMs, durationMs, checkout, why, tasks, needs, from, commit, thenMs, waitMs, machineMs, image, machine }) => ({
    id, ...(machine ? { machine } : {}), ...(image ? { image } : {}), ...(title === undefined ? {} : { title }), status, ...(rejected ? { rejected } : {}), ...(detail && startMs !== undefined ? { startMs } : {}), ...(durationMs === undefined ? {} : { durationMs }),
    ...(commit === undefined ? {} : { commit }), ...(checkout ? { checkout } : {}), ...(why ? { why } : {}), ...(tasks ? { tasks } : {}),
    ...(image || startMs === undefined || durationMs === undefined || status === "running" || status === "waiting" && run.host ? {} : { timeMs: timeOf(run, { id, status, startMs, durationMs, ...(waitMs === undefined ? {} : { waitMs }), ...(machineMs === undefined ? {} : { machineMs }) }) }),
    ...(detail ? { ...(needs ? { needs } : {}), ...(from === undefined ? {} : { from }), ...(thenMs === undefined ? {} : { thenMs }), calls: run.calls.filter(call => call.step === id).map(({ step: _, ...call }) => call) } : {}),
  }))
  const { host } = run
  return { run: { ...(run.id === undefined ? {} : { id: run.id }), where: host ? "host" as const : "local" as const, ...(host?.url ? { url: host.url } : {}), ...(host?.earlier ? { earlier: true as const } : {}), ...(host?.commit ? { commit: host.commit } : {}), ...(host?.why ? { why: host.why } : {}), ...(host?.superseded ? { superseded: true as const } : {}) },
    ...(host?.pushMs === undefined ? {} : { pushMs: host.pushMs }), ciMs: run.totalMs, ...(host?.containers ? { containers: host.containers } : {}), ...(longest ? { longest: longest.id } : {}), ...(reused.length ? { reused: reused.map(step => step.id) } : {}), ...(host?.unsaid ? {} : { steps }),
    ...(detail ? { calls: run.calls.filter(call => call.step === undefined) } : {}) }
}

/** What a step's time went into: its own commands, and what no call covers. */
const timeOf = (run: EndedRun, step: StepTime) => {
  if (run.host) {
    const { waitMs, machineMs } = step
    return { ...(waitMs === undefined ? {} : { waiting: waitMs }), ...(machineMs === undefined ? {} : { machine: machineMs }), exec: Math.max(0, step.durationMs! - (waitMs ?? 0) - (machineMs ?? 0)) }
  }
  // Its own commands, then those and what effect-ci itself did for it.
  const covered = (calls: EndedRun["calls"]) => step.durationMs! - Math.min(step.durationMs!, localTimeline({ id: "", totalMs: step.startMs! + step.durationMs!, calls: [{ name: "", startMs: 0, endMs: step.startMs! }, ...calls] }).uncoveredMs)
  const calls = run.calls.filter(call => call.step === step.id), exec = covered(calls.filter(call => call.name.startsWith("$ "))), all = covered(calls)
  return { exec, effectCi: all - exec, notCovered: step.durationMs! - all }
}
