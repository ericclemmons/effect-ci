import { homedir } from "node:os"
import type { EndedRun, StepTime, StepWhy } from "./run-record.ts"

const seconds = (ms: number) => ms < 60_000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.floor(ms / 60_000)} min ${Math.round(ms % 60_000 / 1000)} s`
const cut = (text: string, width: number) => text.length > width ? `${text.slice(0, Math.max(0, width - 1))}…` : text

export const whyText = (why: StepWhy | undefined): string | undefined => {
  if (!why) return undefined
  switch (why.reason) {
    case "inputs-changed": return `${why.files[0]?.replace(`${homedir()}/`, "~/")} ${"is" in why ? `is ${why.is}` : "changed"}${(why.fileCount ?? 1) > 1 ? ` +${why.fileCount! - 1}` : ""}`
    case "dependency-ran": return `${why.step} gave it something else`
    case "setting-changed": return "from" in why ? `${why.name} ${why.from} → ${why.to}` : `${why.name} changed`
    case "waits-for": return `waits for ${why.step}`
    case "first-run": return "first run"
    case "asks-approval": return "asks for approval"
    case "no-earlier-pass": return "no earlier pass it may reuse"
    case "failed-before": return "failed before"
    case "superseded": return `its run on ${why.name} was superseded`
    case "same-commit": return "same commit"
    case "inputs-unchanged": return "inputs unchanged"
    case "previously-approved": return "previously approved"
    case "commit-id-only": return "only the commit id changed"
    case "forced": return "--force"
    case "always": return `always runs${why.name ? `: ${why.name}` : ""}`
    case "replaced": return cut(why.name, 40)
    case "not-reusable": return cut(why.name, 40)
  }
}

/** The steps it waited for that did something: every step waits for the install. */
const waitedFor = (step: StepTime, steps: ReadonlyArray<StepTime>) => {
  const others = (step.needs ?? []).filter(id => id !== "install" && steps.some(other => other.id === id && !other.quiet && !other.checkout && other.status !== "reused" && other.id !== "checkout"))
  return others.length ? `, after ${others.join(", ")}` : ""
}

/** Why each of these steps ran, a line each: what `ci profile` says above their calls. */
export const whyLines = (steps: ReadonlyArray<StepTime>, all = steps): ReadonlyArray<string> => {
  const said = steps.flatMap(step => { const why = step.status === "ran" || step.status === "failed" ? whyText(step.why) : undefined; return why ? [`${nameOf(step)} ran: ${why}${waitedFor(step, all)}`] : [] })
  return said.length > most ? [...said.slice(0, most - 1), `and ${said.length - most + 1} more: --format=json`] : said
}

const nameOf = (step: StepTime) => step.title ?? step.id

/** Rows of steps that did something, and how wide it may be. */
const most = 12, widest = 80

/** The end of a run in a terminal: what took how long, and which was longest. A row per step that ran; the bar says when. */
export const renderWaterfall = (run: Pick<EndedRun, "ok" | "totalMs" | "steps" | "host">, { colour = false, columns = widest, hereNode }: { readonly colour?: boolean; readonly columns?: number | undefined; /** The Node.js this folder has on this computer. */ readonly hereNode?: string | undefined } = {}): string => {
  const width = Math.min(widest, Math.max(40, columns))
  const paint = (code: string, text: string) => colour && text ? `\x1b[${code}m${text}\x1b[39m` : text
  const orange = (text: string) => paint("38;5;208", text), grey = (text: string) => paint("90", text)
  const of = (status: StepTime["status"]) => run.steps.filter(step => step.status === status)
  const ran = of("ran"), reused = of("reused"), failed = of("failed"), waiting = of("waiting"), running = of("running"), idle = of("skipped")
  const all = [...ran, ...failed, ...of("cancelled"), ...waiting, ...running].filter(step => step.startMs !== undefined), loud = all.filter(step => !step.quiet)
  const timed = loud.length || reused.length ? loud : all
  // Two totals, never one sum: CI's begins when the host has the code.
  const { host } = run, took = host ? `${host.pushMs === undefined ? "" : `push ${seconds(host.pushMs)}, then `}CI ${seconds(run.totalMs)}` : seconds(run.totalMs)
  const about = host ? `\n${[host.url, grey("ci profile · every call")].filter(Boolean).join("\n")}` : ""
  const from = (commit: string | undefined, why: StepWhy | undefined) => [`reused${commit ? ` from ${commit.slice(0, 7)}` : ""}`, ...[whyText(why) ?? []].flat()].join(": ")
  // Nothing ran, and no step to name: in the host's words.
  if (run.ok && !timed.length && !reused.length) return `✓ ${host?.commit ? from(host.commit, { reason: "commit-id-only" }) : host?.why ? host.why : host?.earlier ? "nothing they read changed" : host ? "passed" : "nothing to run"} · ${took}${about}`

  const over = timed.filter(step => step.status !== "running" && step.status !== "waiting" && !step.checkout), longest = over.reduce((a, b) => (b.durationMs ?? 0) > (a.durationMs ?? 0) ? b : a, over[0])
  const counts = [["ran", over.filter(step => !step.image).length], ["still running", running.filter(step => !step.image).length], ["reused", reused.length], ["not run", idle.length]].flatMap(([name, count]) => count ? [`${name} ${count}`] : []).join(" · ")
  const head = waiting.length ? `⏸ ${cut(waiting.map(nameOf).join(", "), 30)} waits for an answer · ${took}` : run.ok ? `✓ passed${host ? " · " : " in "}${took}` : host?.superseded && !failed.length ? `↷ superseded · ${took}` : `× ${failed.length ? `${cut(failed.map(nameOf).join(", "), 30)} ${failed.every(step => step.rejected) ? "rejected" : "failed"}` : "failed"}${host ? " · " : " in "}${took}`
  const lines = [`${run.ok ? head : orange(head)}${" ".repeat(Math.max(2, width - head.length - counts.length))}${grey(counts)}`, ""]

  // Room for the idle row and the folded one. Each reused step has its own, however many.
  const room = most - (idle.length ? 1 : 0)
  const kept = timed.length <= room ? timed : [...timed].sort((a, b) => Number(b.status === "failed") - Number(a.status === "failed") || (b.durationMs ?? 0) - (a.durationMs ?? 0)).slice(0, room - 1)
  const folded = timed.filter(step => !kept.includes(step) && !step.checkout), rows = timed.filter(step => kept.includes(step)).sort((a, b) => a.startMs! - b.startMs!)
  const names = Math.min(24, Math.max(6, ...rows.map(step => nameOf(step).length))), times = Math.max(5, ...rows.map(step => seconds(step.durationMs ?? 0).length))
  const left = 2 + names + 2 + times + 2, mark = "← longest"
  const several = rows.filter(step => !step.checkout).length > 1
  const allFirst = rows.every(step => step.checkout || step.why?.reason === "first-run" || step.why?.reason === "always")
  const why = (step: StepTime) => step.tasks ? `${step.tasks.reused} of ${step.tasks.total} tasks reused` : allFirst && step.why?.reason === "first-run" ? "" : whyText(step.why) ?? ""
  const noteOf = (step: StepTime) => step.status === "waiting" ? "⏸ waits" : step.status === "running" ? "still running" : step.status === "failed" ? step.rejected ? "× rejected" : "× failed" : step.status === "cancelled" && !step.why ? "stopped" : step === longest && several ? mark : ""
  // The longest and the last bar have something behind them.
  const behind = (text: string) => text ? text.length + 2 : 0
  const marked = Math.min(24, Math.max(0, ...reused.map(step => nameOf(step).length)))
  for (const step of reused) {
    const text = `  ⚡ ${cut(nameOf(step), marked).padEnd(marked)}  `
    lines.push(`${text}${grey(cut(from(step.commit, step.why), width - text.length))}`)
  }
  if (!rows.length) return reused.length ? [...lines, "", host?.url, grey("ci profile · every call")].filter(line => line !== undefined).join("\n") : `${lines[0]}${about}`
  // The longest, or the only one, always has its reason too: cut where a bar of 20 leaves no room.
  const main = rows.length === 1 ? rows[0] : longest, note = main ? behind(noteOf(main)) : 0
  const bars = width - left - Math.max(...rows.map(step => behind(noteOf(step))), main ? note + Math.max(0, Math.min(42, behind(why(main)), width - left - note - 20)) : 0)
  const scale = (ms: number) => Math.round(ms / Math.max(1, run.totalMs) * bars)
  for (const step of rows) {
    const start = Math.min(scale(step.startMs!), bars - 1), length = Math.max(1, Math.min(bars, scale(step.startMs! + (step.durationMs ?? 0))) - start)
    // On a host, lighter until its own command began.
    const before = Math.min(length - 1, Math.max(0, scale(step.startMs! + (step.waitMs ?? 0) + (step.machineMs ?? 0)) - start))
    const bar = "░".repeat(before) + "█".repeat(length - before), failedHere = step.status === "failed", isLongest = step === longest && several
    const end = left + start + length
    const note = noteOf(step)
    const says = why(step), space = width - end - behind(note) - 2, fits = says.length > 0 && says.length <= space
    // Else before the bar, where it started late enough.
    const lead = !fits && says && says.length + 2 <= start ? `${grey(says)}  ` : "", gap = " ".repeat(lead ? start - says.length - 2 : start)
    const after = fits ? says : !lead && step === main && space > 6 ? cut(says, space) : ""
    lines.push(`  ${cut(nameOf(step), names).padEnd(names)}  ${seconds(step.durationMs ?? 0).padStart(times)}  ${gap}${lead}${isLongest || failedHere ? orange(bar) : grey(bar)}${note ? `  ${orange(note)}` : ""}${after ? `  ${grey(after)}` : ""}`)
  }
  if (folded.length) lines.push(grey(`  ${folded.length} others  under ${seconds(Math.ceil(Math.max(...folded.map(step => step.durationMs ?? 0)) / 100) * 100)} each`))
  if (idle.length) lines.push(grey(cut(`  – ${idle.map(step => `${nameOf(step)}${step.why ? ` ${whyText(step.why)}` : ""}`).join(", ")}`, width)))
  const lighter = rows.some(step => step.waitMs || step.machineMs) ? [grey("  ░ before its command: its Container, the checkout and the install")] : []
  // What each step ran on, where a host ran it, and this computer's own Node.js where that is another one.
  const machines = [...new Set(rows.flatMap(step => step.machine ?? []))]
  const on = machines.map(machine => grey(`  on ${machine}${machines.length > 1 ? `: ${cut(rows.filter(step => step.machine === machine).map(nameOf).join(", "), 30)}` : ""}`))
  if (hereNode && machines.some(machine => !machine.startsWith(`Node.js ${hereNode} `) && machine.startsWith("Node.js "))) on.push(grey(`  here it is Node.js ${hereNode}`))
  return [...lines, ...lighter, ...on, "", host?.url, grey("ci profile · every call")].filter(line => line !== undefined).join("\n")
}
