// Summarizes the GitHub Actions baseline collected by collect-github.ts.
// Usage: node analyze-github.ts data/github-check-runs.jsonl <bare-clone-of-effect> > data/github-summary.json
import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"

const [file, gitDir] = process.argv.slice(2)
const runs = readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l))
  .filter((r) => r.status === "completed")
  .sort((a, b) => a.created.localeCompare(b.created))

const ms = (a?: string, b?: string) => (a && b ? Date.parse(b) - Date.parse(a) : 0)
const min = (n: number) => Math.round(n / 600) / 100
const pct = (xs: number[], p: number) => {
  const s = [...xs].sort((a, b) => a - b)
  return s.length ? s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))] : 0
}
const dist = (xs: number[]) => ({ n: xs.length, p50: min(pct(xs, 50)), p90: min(pct(xs, 90)), max: min(Math.max(0, ...xs)) })

// Tree per commit, from a partial clone; unknown commits stay undefined.
const trees = new Map<string, string>()
{
  const shas = [...new Set(runs.map((r) => r.sha))]
  const out = execFileSync("git", ["--git-dir", gitDir, "cat-file", "--batch-check=%(objectname) %(objecttype)"], {
    input: shas.map((s) => `${s}^{tree}`).join("\n") + "\n", maxBuffer: 1 << 26, env: { ...process.env, GIT_NO_LAZY_FETCH: "1" },
  }).toString().trim().split("\n")
  out.forEach((line, i) => { const [tree, type] = line.split(" "); if (type === "tree") trees.set(shas[i], tree) })
}

const SETUP = /^(Set up job|Run actions\/checkout|Install dependencies|Pre-pull test container images|Install Chromium|Post |Complete job|Clone base ref)/
const jobMs = (j: any) => ms(j.started, j.completed)
const runWall = (r: any) => {
  const created = r.jobs.map((j: any) => j.created).filter(Boolean).sort()[0] ?? r.created
  const done = r.jobs.map((j: any) => j.completed).filter(Boolean).sort().at(-1) ?? r.updated
  return ms(created, done)
}

const byEvent: Record<string, any> = {}
const runner: Record<string, { jobs: number; minutes: number; queue: number[] }> = {}
let setupMs = 0, workMs = 0, cancelledMs = 0
const seenGreenTree = new Set<string>()
let reusableRuns = 0, reusableMs = 0, flakyTrees = 0
const failedTrees = new Set<string>()
const jobNames: Record<string, number[]> = {}

for (const r of runs) {
  const e = (byEvent[r.event] ??= { runs: 0, conclusions: {}, wall: [] as number[], minutes: 0 })
  e.runs++
  e.conclusions[r.conclusion] = (e.conclusions[r.conclusion] ?? 0) + 1
  const busy = r.jobs.reduce((t: number, j: any) => t + jobMs(j), 0)
  e.minutes += busy
  if (r.conclusion === "success") e.wall.push(runWall(r))
  if (r.conclusion === "cancelled") cancelledMs += busy
  for (const j of r.jobs) {
    const label = (j.labels ?? []).join(",") || "none"
    const x = (runner[label] ??= { jobs: 0, minutes: 0, queue: [] })
    x.jobs++
    x.minutes += jobMs(j)
    if (j.started) x.queue.push(ms(j.created, j.started))
    if (j.conclusion === "success") (jobNames[j.name] ??= []).push(jobMs(j))
    for (const s of j.steps ?? []) (SETUP.test(s.name) ? (setupMs += ms(s.started, s.completed)) : (workMs += ms(s.started, s.completed)))
  }
  const tree = trees.get(r.sha)
  if (!tree) continue
  if (seenGreenTree.has(tree)) { reusableRuns++; reusableMs += busy }
  if (r.conclusion === "success") { if (failedTrees.has(tree) && !seenGreenTree.has(tree)) flakyTrees++; seenGreenTree.add(tree) }
  if (r.conclusion === "failure") failedTrees.add(tree)
}

// Pushes per PR branch and time from each push to its run's verdict.
const branches = new Map<string, any[]>()
for (const r of runs.filter((r) => r.event === "pull_request")) (branches.get(r.branch) ?? branches.set(r.branch, []).get(r.branch)!).push(r)

const totalMs = Object.values(runner).reduce((t, x) => t + x.minutes, 0)
console.log(JSON.stringify({
  window: { from: runs[0]?.created, to: runs.at(-1)?.created },
  runs: runs.length,
  jobs: runs.reduce((t, r) => t + r.jobs.length, 0),
  authors: new Set(runs.map((r) => r.actor)).size,
  prBranches: branches.size,
  pushesPerBranch: { p50: pct([...branches.values()].map((v) => v.length), 50), p90: pct([...branches.values()].map((v) => v.length), 90) },
  treesKnown: `${trees.size}/${new Set(runs.map((r) => r.sha)).size} commits`,
  byEvent: Object.fromEntries(Object.entries(byEvent).map(([k, v]) => [k, { runs: v.runs, conclusions: v.conclusions, greenWallMinutes: dist(v.wall), runnerMinutes: min(v.minutes) }])),
  runnerMinutes: { total: min(totalMs), byLabel: Object.fromEntries(Object.entries(runner).map(([k, v]) => [k, { jobs: v.jobs, minutes: min(v.minutes), queueMinutes: dist(v.queue) }])) },
  stepMinutes: { setup: min(setupMs), work: min(workMs), setupShare: Math.round((100 * setupMs) / (setupMs + workMs)) + "%" },
  cancelledRunnerMinutes: min(cancelledMs),
  sameTreeRechecks: { runs: reusableRuns, runnerMinutes: min(reusableMs), note: "runs whose git tree already had a green Check run earlier in the window" },
  flakyTrees,
  greenJobMinutes: Object.fromEntries(Object.entries(jobNames).sort().map(([k, v]) => [k, dist(v)])),
}, null, 2))
