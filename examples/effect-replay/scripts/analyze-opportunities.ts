// Where could a CI do better than this week of GitHub runs? Reads the collected runs
// and a blob-less clone (trees only) of the repository.
// Usage: node analyze-opportunities.ts data/github-check-runs.jsonl <bare-clone> > data/opportunities.json
import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"

const [file, gitDir] = process.argv.slice(2)
const runs = readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l))
  .filter((r) => r.status === "completed" && r.event !== "workflow_dispatch")
  .sort((a, b) => a.created.localeCompare(b.created))
const t = (s?: string) => (s ? Date.parse(s) : NaN)
const min = (n: number) => Math.round(n / 600) / 100
const pct = (xs: number[], p: number) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))] : 0 }
const dist = (xs: number[]) => ({ n: xs.length, p10: min(pct(xs, 10)), p50: min(pct(xs, 50)), p90: min(pct(xs, 90)) })
const busy = (j: any) => (j.started && j.completed ? t(j.completed) - t(j.started) : 0)
const git = (...args: string[]) => {
  try { return execFileSync("git", ["--git-dir", gitDir, ...args], { env: { ...process.env, GIT_NO_LAZY_FETCH: "1" }, stdio: ["ignore", "pipe", "ignore"], maxBuffer: 1 << 26 }).toString() }
  catch { return undefined }
}
const isAgent = (r: any) => r.event === "pull_request" && r.branch?.startsWith("agent/")
// The "Types" job is an aggregate gate (3 s); leave it out of check work.
const checks = (r: any) => r.jobs.filter((j: any) => j.name !== "Types")

// 1. Cancelled runs: what had finished green (thrown away), what was killed mid-flight,
//    and how far each killed job had got relative to its own typical duration.
const typical = new Map<string, number>()
{
  const by: Record<string, number[]> = {}
  for (const r of runs) for (const j of checks(r)) if (j.conclusion === "success") (by[j.name] ??= []).push(busy(j))
  for (const [k, v] of Object.entries(by)) typical.set(k, pct(v, 50))
}
const cancel = { pr: { runs: 0, finishedGreenMs: 0, killedMs: 0, killedNearlyDone: 0, killedJobs: 0, neverStartedJobs: 0 }, main: { runs: 0, finishedGreenMs: 0, killedMs: 0, killedNearlyDone: 0, killedJobs: 0, neverStartedJobs: 0 } }
for (const r of runs.filter((r) => r.conclusion === "cancelled")) {
  const c = r.event === "push" ? cancel.main : cancel.pr
  c.runs++
  for (const j of checks(r)) {
    if (j.conclusion === "success") c.finishedGreenMs += busy(j)
    else if (j.conclusion === "cancelled" && j.started) {
      c.killedJobs++; c.killedMs += busy(j)
      if (busy(j) >= 0.75 * (typical.get(j.name) ?? Infinity)) c.killedNearlyDone++
    } else if (!j.started) c.neverStartedJobs++
  }
}

// 2. Push cadence per branch: the gap from one push's run to the next, agents vs humans.
//    A run that takes ~7 min cannot finish if the next push lands sooner.
const branches = new Map<string, any[]>()
for (const r of runs.filter((r) => r.event === "pull_request")) (branches.get(r.branch) ?? branches.set(r.branch, []).get(r.branch)!).push(r)
const gaps = { agent: [] as number[], human: [] as number[] }
const incremental = { pairs: 0, filesChanged: [] as number[], onlyNonCode: 0 }
for (const [branch, rs] of branches) {
  const pushes = [...new Map(rs.map((r) => [r.sha, r])).values()]
  for (let i = 1; i < pushes.length; i++) {
    gaps[branch.startsWith("agent/") ? "agent" : "human"].push(t(pushes[i].created) - t(pushes[i - 1].created))
    const diff = git("diff", "--no-renames", "--name-only", pushes[i - 1].sha, pushes[i].sha)
    if (diff === undefined) continue
    const files = diff.trim().split("\n").filter(Boolean)
    incremental.pairs++
    incremental.filesChanged.push(files.length)
    if (files.length && files.every((f) => /\.(md|mdx)$/.test(f) || f.startsWith(".changeset/"))) incremental.onlyNonCode++
  }
}

// 3. main: which commits never got a verdict, and how long main went unverified.
const mainRuns = runs.filter((r) => r.event === "push" && r.branch === "main")
const mainShas = [...new Set(mainRuns.map((r) => r.sha))]
const greenMain = mainRuns.filter((r) => r.conclusion === "success")
const unverifiedStretches: number[] = []
{
  let last = mainRuns[0]?.created
  for (const r of mainRuns) if (r.conclusion === "success") { unverifiedStretches.push(t(r.created) - t(last)); last = r.created }
}

// 4. Failing runs: how soon the first failure was known vs when the run reported.
const firstFailure: number[] = [], runVerdict: number[] = []
for (const r of runs.filter((r) => r.conclusion === "failure")) {
  const failed = checks(r).filter((j: any) => j.conclusion === "failure").map((j: any) => t(j.completed)).sort()
  const start = Math.min(...r.jobs.map((j: any) => t(j.created)))
  const end = Math.max(...r.jobs.map((j: any) => t(j.completed) || 0))
  if (failed.length) { firstFailure.push(failed[0] - start); runVerdict.push(end - start) }
}
const failingJobs: Record<string, number> = {}
for (const r of runs.filter((r) => r.conclusion === "failure")) for (const j of checks(r)) if (j.conclusion === "failure") failingJobs[j.name] = (failingJobs[j.name] ?? 0) + 1

// 5. Change-scoped jobs: the dprint plugin job only reads packages/tools/dprint, yet runs on every push.
let dprintRuns = 0, dprintNeeded = 0, dprintKnown = 0, dprintWastedMs = 0
for (const r of runs) {
  const job = r.jobs.find((j: any) => j.name === "dprint plugin")
  if (!job) continue
  dprintRuns++
  const base = git("merge-base", "origin/main", r.sha) ?? git("merge-base", "main", r.sha)
  const parent = r.event === "push" ? `${r.sha}^` : base?.trim()
  if (!parent) continue
  const diff = git("diff", "--no-renames", "--name-only", parent, r.sha, "--", "packages/tools/dprint", "pnpm-lock.yaml", ".github")
  if (diff === undefined) continue
  dprintKnown++
  if (diff.trim()) dprintNeeded++
  else dprintWastedMs += busy(job)
}

// 6. Concurrency: how many check jobs wanted a runner at once, and queue time under load.
const events: [number, number][] = []
for (const r of runs) for (const j of r.jobs) if (j.started && j.completed) { events.push([t(j.started), 1], [t(j.completed), -1]) }
events.sort((a, b) => a[0] - b[0] || a[1] - b[1])
let live = 0, peak = 0
for (const [, d] of events) { live += d; peak = Math.max(peak, live) }

console.log(JSON.stringify({
  cancelled: Object.fromEntries(Object.entries(cancel).map(([k, c]) => [k, {
    runs: c.runs, finishedGreenMinutesDiscarded: min(c.finishedGreenMs), killedMinutes: min(c.killedMs),
    killedJobs: c.killedJobs, killedAt75PercentOrMore: c.killedNearlyDone, neverStartedJobs: c.neverStartedJobs,
  }])),
  pushGapMinutes: { agent: dist(gaps.agent), human: dist(gaps.human), underSevenMinutes: {
    agent: `${gaps.agent.filter((g) => g < 7 * 60000).length}/${gaps.agent.length}`,
    human: `${gaps.human.filter((g) => g < 7 * 60000).length}/${gaps.human.length}` } },
  pushToPush: { pairs: incremental.pairs, filesChanged: { p50: pct(incremental.filesChanged, 50), p90: pct(incremental.filesChanged, 90) },
    oneOrTwoFiles: incremental.filesChanged.filter((n) => n <= 2).length, docsOrChangesetOnly: incremental.onlyNonCode },
  main: { commitsWithRuns: mainShas.length, green: greenMain.length, cancelled: mainRuns.filter((r) => r.conclusion === "cancelled").length,
    unverifiedStretchMinutes: dist(unverifiedStretches) },
  failures: { runs: firstFailure.length, firstFailureMinutes: dist(firstFailure), runVerdictMinutes: dist(runVerdict), byJob: failingJobs },
  dprintPlugin: { runs: dprintRuns, diffKnown: dprintKnown, touchedItsInputs: dprintNeeded, minutesOnUntouchedInputs: min(dprintWastedMs) },
  reruns: runs.filter((r) => r.attempt > 1).length,
  peakConcurrentJobs: peak,
  agentShare: { prRuns: `${runs.filter(isAgent).length}/${runs.filter((r) => r.event === "pull_request").length}` },
}, null, 2))
