#!/usr/bin/env node
// Reads a Turbo run summary (`turbo run … --summarize`) and prints the numbers
// the benchmark reports: wall time, summed task time, the slowest dependency
// chain (critical path) and the most tasks that ran at once.
//
//   node analyze.mjs app/.turbo/runs/<id>.json [--json]
import fs from "node:fs"

const file = process.argv[2]
if (!file) throw Error("usage: analyze.mjs <turbo run summary> [--json]")
const summary = JSON.parse(fs.readFileSync(file, "utf8"))
export const analyze = summary => {
  const tasks = new Map(summary.tasks.map(task => [task.taskId, task]))
  const duration = task => (task.execution?.endTime ?? 0) - (task.execution?.startTime ?? 0)
  const chain = new Map()
  const longest = id => {
    if (chain.has(id)) return chain.get(id)
    const task = tasks.get(id)
    const before = (task.dependencies ?? []).filter(dep => tasks.has(dep)).map(longest)
      .reduce((best, next) => next.ms > best.ms ? next : best, { ms: 0, path: [] })
    const result = { ms: before.ms + duration(task), path: [...before.path, id] }
    chain.set(id, result)
    return result
  }
  const critical = [...tasks.keys()].map(longest).reduce((best, next) => next.ms > best.ms ? next : best)
  const events = summary.tasks.flatMap(task => [[task.execution.startTime, 1], [task.execution.endTime, -1]])
    .sort((a, b) => a[0] - b[0] || a[1] - b[1])
  let running = 0, peak = 0
  for (const [, delta] of events) peak = Math.max(peak, running += delta)
  const durations = summary.tasks.map(duration)
  return {
    tasks: summary.tasks.length,
    cached: summary.tasks.filter(task => task.cache?.status === "HIT").length,
    wallMs: summary.execution.endTime - summary.execution.startTime,
    taskMs: durations.reduce((a, b) => a + b, 0),
    slowestTaskMs: Math.max(...durations),
    criticalPathMs: critical.ms,
    criticalPath: critical.path,
    peakConcurrency: peak,
  }
}
const result = analyze(summary)
if (process.argv.includes("--json")) console.log(JSON.stringify(result))
else {
  const s = ms => `${(ms / 1000).toFixed(1)}s`
  console.log(`${result.tasks} tasks (${result.cached} cached); wall ${s(result.wallMs)}; summed task time ${s(result.taskMs)}; ` +
    `critical path ${s(result.criticalPathMs)} over ${result.criticalPath.length} tasks; slowest task ${s(result.slowestTaskMs)}; peak ${result.peakConcurrency} at once`)
  console.log(`critical path: ${result.criticalPath.join(" → ")}`)
}
