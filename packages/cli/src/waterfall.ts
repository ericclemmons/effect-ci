import type { RunRecord, StepTime, StepWhy } from "./run-record.ts"

const seconds = (ms: number) => ms < 60_000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.floor(ms / 60_000)} min ${Math.round(ms % 60_000 / 1000)} s`
const cut = (text: string, width: number) => text.length > width ? `${text.slice(0, Math.max(0, width - 1))}…` : text

export const whyText = (why: StepWhy | undefined): string | undefined => {
  if (!why) return undefined
  switch (why.reason) {
    case "inputs-changed": return `${why.files[0]} changed${why.files.length > 1 ? ` +${why.files.length - 1}` : ""}`
    case "dependency-ran": return `${why.step} gave it something else`
    case "setting-changed": return `${why.name} changed`
    case "waits-for": return `waits for ${why.step}`
    case "first-run": return "first run"
    case "failed-before": return "failed before"
    case "forced": return "--force"
    case "always": return "always runs"
    case "not-reusable": return undefined
  }
}

/** Rows of steps that did something, and how wide it may be. */
const most = 12, widest = 80

/** The end of a run in a terminal: what took how long, and which was longest. A row per step that ran; the bar says when. */
export const renderWaterfall = (run: Pick<RunRecord, "ok" | "totalMs" | "steps">, { colour = false, columns = widest } = {}): string => {
  const width = Math.min(widest, Math.max(40, columns))
  const paint = (code: string, text: string) => colour && text ? `\x1b[${code}m${text}\x1b[39m` : text
  const orange = (text: string) => paint("38;5;208", text), grey = (text: string) => paint("90", text)
  const of = (status: StepTime["status"]) => run.steps.filter(step => step.status === status)
  const ran = of("ran"), reused = of("reused"), failed = of("failed"), idle = [...of("skipped"), ...of("waiting")]
  const all = [...ran, ...failed, ...of("cancelled")].filter(step => step.startMs !== undefined), loud = all.filter(step => !step.quiet)
  const timed = loud.length || reused.length ? loud : all
  if (run.ok && !timed.length) return `✓ ${reused.length ? "nothing they read changed" : "nothing to run"} · ${seconds(run.totalMs)}`

  const longest = timed.reduce((a, b) => (b.durationMs ?? 0) > (a.durationMs ?? 0) ? b : a, timed[0]!)
  const counts = [["ran", timed.length], ["reused", reused.length], ["not run", idle.length]].flatMap(([name, count]) => count ? [`${name} ${count}`] : []).join(" · ")
  const head = run.ok ? `✓ passed in ${seconds(run.totalMs)}` : `× ${failed.length ? `${cut(failed.map(step => step.id).join(", "), 30)} failed` : "failed"} in ${seconds(run.totalMs)}`
  const lines = [`${run.ok ? head : orange(head)}${" ".repeat(Math.max(2, width - head.length - counts.length))}${grey(counts)}`, ""]

  // Room for the reused row, the idle one and the folded one.
  const room = most - (reused.length ? 1 : 0) - (idle.length ? 1 : 0)
  const kept = timed.length <= room ? timed : [...timed].sort((a, b) => Number(b.status === "failed") - Number(a.status === "failed") || (b.durationMs ?? 0) - (a.durationMs ?? 0)).slice(0, room - 1)
  const folded = timed.filter(step => !kept.includes(step)), rows = timed.filter(step => kept.includes(step)).sort((a, b) => a.startMs! - b.startMs!)
  const names = Math.min(24, Math.max(6, ...rows.map(step => step.id.length))), times = Math.max(5, ...rows.map(step => seconds(step.durationMs ?? 0).length))
  const left = 2 + names + 2 + times + 2, mark = "← longest"
  // The longest bar is always followed by its mark, so the bars leave room for it.
  const bars = width - left - (rows.length > 1 ? mark.length + 2 : 0)
  const scale = (ms: number) => Math.round(ms / Math.max(1, run.totalMs) * bars)
  if (reused.length) {
    const text = `  ⚡ ${reused.length} reused  `
    lines.push(`${text}${grey(cut(reused.map(step => step.id).join(", "), width - text.length))}`)
  }
  const allFirst = rows.every(step => step.why?.reason === "first-run")
  for (const step of rows) {
    const start = Math.min(scale(step.startMs!), bars - 1), length = Math.max(1, Math.min(bars, scale(step.startMs! + (step.durationMs ?? 0))) - start)
    const bar = "█".repeat(length), failedHere = step.status === "failed", isLongest = step === longest && rows.length > 1
    const end = left + start + length
    const note = failedHere ? "× failed" : isLongest ? mark : ""
    const room = width - end - (note ? note.length + 2 : 0) - 2, why = step.tasks ? `${step.tasks.reused} of ${step.tasks.total} tasks reused` : allFirst ? undefined : whyText(step.why), fits = why && why.length <= room ? why : ""
    lines.push(`  ${cut(step.id, names).padEnd(names)}  ${seconds(step.durationMs ?? 0).padStart(times)}  ${" ".repeat(start)}${isLongest || failedHere ? orange(bar) : grey(bar)}${note ? `  ${orange(note)}` : ""}${fits ? `  ${grey(fits)}` : ""}`)
  }
  if (folded.length) lines.push(grey(`  ${folded.length} others  under ${seconds(Math.ceil(Math.max(...folded.map(step => step.durationMs ?? 0)) / 100) * 100)} each`))
  if (idle.length) lines.push(grey(cut(`  – ${idle.map(step => `${step.id}${step.why ? ` ${whyText(step.why)}` : ""}`).join(", ")}`, width)))
  return [...lines, "", grey("ci profile · every call")].join("\n")
}
