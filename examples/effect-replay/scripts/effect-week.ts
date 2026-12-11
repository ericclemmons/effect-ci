// The pilot's week, both ways, for the docs homepage: apps/docs/src/effect-week.json.
//
//   node scripts/effect-week.ts > ../../apps/docs/src/effect-week.json
//
// GitHub's side is measured: every push of the 20 pilot PRs and their merge commits on main, with
// each job's queue, start, end and conclusion from data/github-check-runs.jsonl.gz, cancellations
// at the moment they happened.
//
// Effect CI's side is simulated on the same pushes, at the same times, from measured inputs:
// - each job's duration: the lockfile-image runs measured on Cloudflare (data/replay/runs, or
//   data/replay/warm when it holds runs; green runs only), median per job; Bundle isn't replayed, so it uses
//   GitHub's median green time
// - each job's pass or fail: GitHub's conclusion for that commit (green when GitHub never finished it)
// - what each push runs: data/predictions.json (level L2), per commit and job, `run`, `reuse` (an earlier
//   result still holds) or `keep` (the job in flight on the branch still holds; it keeps running)
// - supersede: a push cancels only the in-flight jobs it doesn't keep; main never cancels
// - the merge queue: each merge commit is verified at its real merge time, before it lands; there is
//   no run on main afterwards
// Without data/predictions.json every job runs and every in-flight job is cancelled, as on GitHub,
// and the output says `predictions: "pending"`.
import fs from "node:fs"
import path from "node:path"
import zlib from "node:zlib"

const here = path.dirname(path.dirname(new URL(import.meta.url).pathname))
const data = (...parts: string[]) => path.join(here, "data", ...parts)
const readJson = (file: string) => JSON.parse(fs.readFileSync(file, "utf8"))

interface GhJob { name: string; conclusion: string | null; created: string | null; started: string | null; completed: string | null }
interface GhRun { id: number; event: string; branch: string; sha: string; conclusion: string | null; created: string; updated: string; jobs: GhJob[] }
interface PilotPr { number: number; author: string; title: string; branch: string; mergedAt: string; shas: string[]; mergeCommit: string }

const pilot = readJson(data("pilot.json")).pilot as PilotPr[]
const runs = zlib.gunzipSync(fs.readFileSync(data("github-check-runs.jsonl.gz"))).toString("utf8").trim().split("\n")
  .map(line => JSON.parse(line) as GhRun)
const ms = (iso: string | null | undefined) => (iso ? Date.parse(iso) : NaN)
const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b), mid = Math.floor(s.length / 2)
  return !s.length ? NaN : s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2
}
// "Types" only collects the Types matrix; it fails whenever a Types job is cancelled. Not a check.
const isCheck = (job: GhJob) => job.name !== "Types" && job.conclusion !== "skipped"

// ── The pushes ───────────────────────────────────────────────────────────────
const shaOf = new Map<string, { pr: PilotPr; merge: boolean }>()
for (const pr of pilot) {
  for (const sha of pr.shas) shaOf.set(sha, { pr, merge: false })
  shaOf.set(pr.mergeCommit, { pr, merge: true })
}
const ghRuns = runs.filter(run => shaOf.has(run.sha) && run.event !== "workflow_dispatch").sort((a, b) => a.created.localeCompare(b.created))
const t0 = ms(ghRuns[0]!.created) - 60_000
const sec = (at: number) => Math.round((at - t0) / 1000)

// Lanes: main first, then the PRs in order of their first push.
const order = [...pilot].sort((a, b) => ms(runs.find(r => r.sha === a.shas[0])?.created) - ms(runs.find(r => r.sha === b.shas[0])?.created))
const lanes = [
  { id: "main", label: "main", title: "Merge commits of these 20 PRs", author: "", agent: false, url: "https://github.com/Effect-TS/effect/commits/main" },
  ...order.map(pr => ({ id: String(pr.number), label: `#${pr.number}`, title: pr.title, author: pr.author, agent: pr.branch.startsWith("agent/"),
    url: `https://github.com/Effect-TS/effect/pull/${pr.number}` })),
]
const laneOf = (sha: string) => { const { pr, merge } = shaOf.get(sha)!; return merge ? 0 : lanes.findIndex(lane => lane.id === String(pr.number)) }

const jobNames = [...new Set(ghRuns.flatMap(run => run.jobs.filter(isCheck).map(job => job.name)))].sort()
const jobIndex = new Map(jobNames.map((name, i) => [name, i]))

// Job tuple: [job, queued, started, ended, state] (in the output, times are relative to the run's push); state s = green, f = failed, c = cancelled,
// k = kept across a push (Effect CI), r = reused (Effect CI: an earlier result, no run).
type State = "s" | "f" | "c" | "k" | "r"
type JobBar = [number, number, number, number, State]
interface Run { lane: number; sha: string; kind: "push" | "merge"; push: number; end: number; verdict: number | null; result: "success" | "failure" | "cancelled"; jobs: JobBar[] }

// ── GitHub, measured ─────────────────────────────────────────────────────────
const github: Run[] = ghRuns.map(run => {
  const push = ms(run.created)
  const jobs: JobBar[] = run.jobs.filter(isCheck).map(job => {
    const queued = ms(job.created) || push, ended = ms(job.completed) || ms(run.updated)
    const started = Math.min(ms(job.started) || ended, ended)
    const state: State = job.conclusion === "success" ? "s" : job.conclusion === "failure" ? "f" : "c"
    return [jobIndex.get(job.name)!, sec(queued), sec(started), sec(ended), state]
  })
  const end = Math.max(sec(push), sec(ms(run.updated)), ...jobs.map(j => j[3]))
  const result = run.conclusion === "success" ? "success" : run.conclusion === "failure" ? "failure" : "cancelled"
  return { lane: laneOf(run.sha), sha: run.sha, kind: shaOf.get(run.sha)!.merge ? "merge" : "push", push: sec(push), end,
    verdict: result === "cancelled" ? null : end, result, jobs }
})

// ── Effect CI's inputs, measured on Cloudflare ───────────────────────────────
const replayDir = fs.existsSync(data("replay", "warm")) && fs.readdirSync(data("replay", "warm")).some(f => f.endsWith(".json")) ? "warm" : "runs"
const measured = fs.readdirSync(data("replay", replayDir)).filter(f => f.endsWith(".json")).map(f => readJson(data("replay", replayDir, f)))
  .filter(run => run.setup === "image" && run.status === "complete")
  // Green runs only: a red job's time (a Deno Postgres hook timeout in warm run 2) isn't its usual time.
  .filter(run => Object.values(run.checks).every((check: any) => check.pass))
interface Duration { start: number; total: number; source: "cloudflare" | "github" }
const durations = new Map<string, Duration>()
for (const name of jobNames) {
  const checks = measured.map(run => run.checks[name]).filter(Boolean)
  if (checks.length) {
    durations.set(name, { start: median(checks.map((c: any) => c.queueMs + c.containerStartMs)) / 1000, total: median(checks.map((c: any) => c.endMs)) / 1000, source: "cloudflare" })
  } else {
    // Not replayed on Cloudflare (Bundle needs the pull request's base): GitHub's median green job.
    const busy = runs.flatMap(run => run.jobs).filter(job => job.name === name && job.conclusion === "success").map(job => (ms(job.completed) - ms(job.started)) / 1000)
    durations.set(name, { start: 0, total: median(busy), source: "github" })
  }
}

// ── What each push runs, predicted from traced read sets ─────────────────────
type Decision = "run" | "reuse" | "keep"
const predictionsFile = data("predictions.json")
const predictions = fs.existsSync(predictionsFile) ? readJson(predictionsFile) : undefined
// { commits: [{ sha, kind, levels: { L2: { <GitHub job name>: decision }, L3: … } }] }. L2 keeps
// GitHub's job shape, so both halves show the same jobs; L3 (tests split per vitest project) isn't shown.
const level = new Map<string, Record<string, string>>(
  (predictions?.commits ?? []).map((commit: any) => [commit.sha, commit.levels?.L2 ?? {}]))
// GitHub cancelled three pilot commits before any job started, so nothing predicts them: every job runs.
const unpredicted = new Set<string>()
const decisionOf = (sha: string, job: string): Decision => {
  if (!predictions) return "run"
  if (!Object.keys(level.get(sha) ?? {}).length) { unpredicted.add(sha); return "run" }
  const decision = level.get(sha)?.[job]
  if (decision === "run" || decision === "reuse" || decision === "keep") return decision
  throw Error(`predictions.json: no L2 decision for ${sha.slice(0, 8)} ${job}`)
}

// ── Effect CI, simulated on the same pushes ──────────────────────────────────
// Every GitHub run's commit, at its real push time, with the same checks GitHub ran for it.
interface Exec { bar: JobBar; branch: string; green: boolean; owners: Run[] }
const effect: Run[] = []
const inflight = new Map<string, Exec>() // branch + job → the execution whose result is pending
const owners = new Map<Run, Exec[]>()
let unknownOutcomes = 0
// A run GitHub cancelled before any job started has no jobs; Effect CI runs that event's usual checks.
const usual = (event: string) => {
  const sets = new Map<string, number>()
  for (const run of ghRuns) if (run.event === event) {
    const key = run.jobs.filter(isCheck).map(job => job.name).sort().join("\0")
    if (key) sets.set(key, (sets.get(key) ?? 0) + 1)
  }
  return [...sets].sort((a, b) => b[1] - a[1])[0]![0].split("\0").map(name => ({ name, conclusion: null }) as GhJob)
}
for (const run of ghRuns) {
  const { pr, merge } = shaOf.get(run.sha)!
  const push = ms(run.created)
  const at = merge ? ms(pr.mergedAt) : push
  const branch = merge ? `queue:${run.sha}` : pr.branch
  const sim: Run = { lane: laneOf(run.sha), sha: run.sha, kind: merge ? "merge" : "push", push: sec(at), end: sec(at), verdict: null, result: "success", jobs: [] }
  owners.set(sim, [])
  const checks = run.jobs.filter(isCheck)
  for (const job of checks.length ? checks : usual(run.event)) {
    const key = `${branch}\0${job.name}`
    const live = inflight.get(key)
    const running = live && live.bar[3] > sec(at) && live.bar[4] !== "c" ? live : undefined
    const decision = decisionOf(run.sha, job.name)
    if (running && decision !== "keep") { running.bar[3] = sec(at); running.bar[4] = "c"; inflight.delete(key) }
    if (decision === "reuse") { sim.jobs.push([jobIndex.get(job.name)!, sec(at), sec(at), sec(at), "r"]); continue }
    if (decision === "keep" && running) {
      running.bar[4] = "k"; running.owners.push(sim); owners.get(sim)!.push(running)
      sim.jobs.push([jobIndex.get(job.name)!, sec(at), sec(at), sec(at), "k"])
      continue
    }
    const d = durations.get(job.name)!
    const known = job.conclusion === "success" || job.conclusion === "failure"
    if (!known) unknownOutcomes++
    const green = job.conclusion !== "failure"
    const bar: JobBar = [jobIndex.get(job.name)!, sec(at), sec(at + d.start * 1000), sec(at + d.total * 1000), green ? "s" : "f"]
    const exec: Exec = { bar, branch, green, owners: [sim] }
    sim.jobs.push(bar); owners.get(sim)!.push(exec)
    inflight.set(key, exec)
  }
  effect.push(sim)
}
// Kept bars finish green or red; a push's verdict is its last result, unless one was cancelled.
for (const sim of effect) {
  const execs = owners.get(sim)!
  for (const exec of execs) if (exec.bar[4] === "k" && exec.bar[3] > 0) exec.bar[4] = exec.green ? "k" : "f"
  const cancelled = execs.some(exec => exec.bar[4] === "c")
  const ends = [sim.push, ...execs.map(exec => exec.bar[3])]
  sim.end = Math.max(...ends, ...sim.jobs.map(j => j[3]))
  sim.result = cancelled ? "cancelled" : execs.some(exec => !exec.green) ? "failure" : "success"
  sim.verdict = cancelled ? null : sim.end
}

// ── Time: real, with idle stretches shortened ────────────────────────────────
// Real relative time while any run is in flight; a quiet stretch longer than GAP plays as GAP.
// Breakpoints [real, played], both in seconds from t0.
const GAP = 240
const spans = [...github, ...effect].map(run => [run.push, Math.max(run.end, ...run.jobs.map(j => j[3]))] as const).sort((a, b) => a[0] - b[0])
const busy: Array<[number, number]> = []
for (const [from, to] of spans) {
  const last = busy.at(-1)
  if (last && from <= last[1] + GAP) last[1] = Math.max(last[1], to)
  else busy.push([from, to])
}
const warp: Array<[number, number]> = [[0, 0]]
let played = busy[0]![0]
warp.push([busy[0]![0], played])
for (let i = 0; i < busy.length; i++) {
  const [from, to] = busy[i]!
  played += to - from
  warp.push([to, played])
  const next = busy[i + 1]
  if (next) { played += GAP; warp.push([next[0], played]) }
}
played += 60
warp.push([busy.at(-1)![1] + 60, played])

// ── Totals, for the caption and the finished state ───────────────────────────
const minutes = (list: Run[], pick: (run: Run, job: JobBar) => boolean) =>
  Math.round(list.flatMap(run => run.jobs.filter(job => pick(run, job)).map(job => job[3] - job[2])).reduce((a, b) => a + b, 0) / 60)
const verdictMedian = (list: Run[]) => Math.round(median(list.filter(run => run.kind === "push" && run.verdict !== null).map(run => run.verdict! - run.push)) / 6) / 10
const totals = (list: Run[], wasted: (run: Run, job: JobBar) => boolean) => ({
  pushes: list.filter(run => run.kind === "push").length,
  verdicts: list.filter(run => run.kind === "push" && run.verdict !== null).length,
  verdictMinutesP50: verdictMedian(list),
  runnerMinutes: minutes(list, () => true),
  wastedMinutes: minutes(list, wasted),
  merges: pilot.length,
  mainVerified: list.filter(run => run.kind === "merge" && run.result === "success").length,
})

// Each job's times relative to its run's push, to keep the file small.
const compact = ({ jobs, ...run }: Run) => ({ ...run, jobs: jobs.map(([job, queued, started, ended, state]) => [job, queued - run.push, started - run.push, ended - run.push, state]) })

const out = {
  source: "examples/effect-replay/scripts/effect-week.ts",
  repo: "Effect-TS/effect",
  window: { from: new Date(t0).toISOString(), to: new Date(t0 + warp.at(-1)![0] * 1000).toISOString() },
  predictions: predictions ? "ready" : "pending",
  provenance: {
    github: `measured on GitHub: ${github.length} Check runs of ${pilot.length} merged PRs (${github.filter(r => r.kind === "push").length} pushes, ${pilot.length} merge commits on main)`,
    durations: Object.fromEntries([...durations].map(([name, d]) => [name, d.source])),
    cloudflareRuns: measured.map(run => `${run.upstream.slice(0, 8)} ${run.instance.slice(0, 11)}`),
    cloudflareMaxStartSeconds: Math.round(Math.max(...measured.flatMap(run => Object.values(run.checks).map((check: any) => check.containerStartMs))) / 1000),
    cloudflareSet: replayDir,
    decisions: predictions ? "predicted from traced read sets: data/predictions.json, level L2" : "pending: every job runs, every in-flight job is cancelled",
    outcomesAssumedGreen: unknownOutcomes,
    unpredicted: [...unpredicted].map(sha => sha.slice(0, 8)),
    traceCommit: predictions?.traceCommit?.slice(0, 8) ?? null,
  },
  jobs: jobNames,
  durations: Object.fromEntries([...durations].map(([name, d]) => [name, [Math.round(d.start), Math.round(d.total)]])),
  lanes,
  warp,
  github: { totals: totals(github, run => run.result === "cancelled"), runs: github.map(compact) },
  effect: { totals: totals(effect, (_, job) => job[4] === "c"), runs: effect.map(compact) },
}
console.log(JSON.stringify(out))
