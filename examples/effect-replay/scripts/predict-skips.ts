#!/usr/bin/env node
// What effect-ci would skip on Effect's real pushes, predicted from traced read sets.
//
//   node scripts/predict-skips.ts <traces-dir> <bare-clone> [--split] [--compare <traces-dir-2>] > data/skips.json
//
// A job's result at commit a still holds at commit b when the diff a..b touches none of the files
// the job read and adds or deletes nothing in a folder it listed (packages/ci/src/supersede.ts
// `changedInput`), and, when it read installed dependencies, the lockfile, pnpm-workspace.yaml and
// patches/ are unchanged. Read sets come from one traced commit (scripts/trace-jobs.ts) and stand in
// for every commit's. A job without a complete, green trace always runs. Durations are GitHub's.
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { parseArgs } from "node:util"
import zlib from "node:zlib"

const here = path.dirname(path.dirname(new URL(import.meta.url).pathname))
const { values, positionals } = parseArgs({ allowPositionals: true, options: {
  split: { type: "boolean" }, compare: { type: "string" }, predictions: { type: "string" }, spot: { type: "string" }, runs: { type: "string", default: path.join(here, "data", "github-check-runs.jsonl") },
} })
const [tracesDir, gitDir] = positionals
if (!tracesDir || !gitDir) throw Error("usage: predict-skips.ts <traces-dir> <bare-clone> [--split] [--compare <traces-dir-2>]")

// ── Read sets ────────────────────────────────────────────────────────────────
/** Every trace of a commit: data/traces/<sha12>/*.json as trace-jobs.ts writes them, or the
 * committed data/traces/<sha12>.jsonl.gz (one trace per line). */
export const readTraces = (from: string): any[] => from.endsWith(".jsonl.gz")
  ? zlib.gunzipSync(fs.readFileSync(from)).toString("utf8").trim().split("\n").map(line => JSON.parse(line))
  : fs.readdirSync(from).filter(f => f.endsWith(".json") && !f.startsWith("_")).map(f => JSON.parse(fs.readFileSync(path.join(from, f), "utf8")))
interface ReadSet { readonly job: string; readonly files: ReadonlySet<string>; readonly dirs: ReadonlySet<string>; readonly lockfile: boolean; readonly seconds: number }
const loadReadSets = (directory: string) => {
  const sets = new Map<string, ReadSet>(), untraced: Record<string, string> = {}
  for (const t of readTraces(directory)) {
    if (t.exitCode !== 0 || t.incomplete) { untraced[t.job] = t.incomplete ? `incomplete: ${t.incomplete}` : `exit ${t.exitCode}`; continue }
    sets.set(t.job, { job: t.job, files: new Set(t.files), dirs: new Set(t.dirs), lockfile: t.lockfile, seconds: t.seconds })
  }
  // fspy misses most of what Bun reads: its folder listings, and the sources its module loader
  // loads (Test (Bun) [effect] reads test/Config.test.ts but not src/Config.ts). A Bun job's
  // inputs are taken as its own traced reads plus those of the Node job (or vitest project) that
  // runs the same tests. A Bun project with no Node twin is untraced: it always runs.
  const borrowed: Record<string, string> = {}
  const twinOf = (job: string) => job === "Test (Bun (effect/ui))" ? "Test (Node (effect/ui, flush 1))" : job.replace("Test (Bun)", "Test (Node)")
  for (const [job, read] of sets) {
    if (!job.startsWith("Test (Bun")) continue
    const twin = sets.get(twinOf(job))
    if (!twin) { sets.delete(job); untraced[job] = "Bun: fspy misses its reads, and no Node twin"; continue }
    sets.set(job, { ...read, files: new Set([...read.files, ...twin.files]), dirs: new Set([...read.dirs, ...twin.dirs]) })
    borrowed[job] = twin.job
  }
  return { sets, untraced, borrowed }
}
const collections: Array<Map<string, ReadSet>> = []
const traced = loadReadSets(tracesDir)
collections.push(traced.sets)
const other = values.compare ? loadReadSets(values.compare) : undefined
if (other) collections.push(other.sets)

// ── Inputs per commit: a fingerprint of each job's read set ─────────────────
// What effect-ci compares (packages/ci/src/trace.ts): each read file's content (its blob id here;
// missing when the job probed for it and it wasn't there, "dir" for a folder) and each listed
// folder's entries. Equal fingerprints at a and b ⇔ the diff a..b touches none of the job's inputs
// (supersede.ts `changedInput`). Folder entries come from Git, so ignored files don't count.
// A job that read installed dependencies also keys on the lockfile, pnpm-workspace.yaml and
// patches/ (the image), and every job keys on check.yml and .github/actions (the job itself).
import { createHash } from "node:crypto"
const git = (...args: string[]) => execFileSync("git", ["--git-dir", gitDir, ...args], { encoding: "utf8", maxBuffer: 1 << 28, env: { ...process.env, GIT_NO_LAZY_FETCH: "1" }, stdio: ["ignore", "pipe", "ignore"] })
const fingerprintCache = new Map<string, Map<string, string> | null>()
const fingerprints = (sha: string): Map<string, string> | null => {
  if (fingerprintCache.has(sha)) return fingerprintCache.get(sha)!
  let out: string
  try { out = git("ls-tree", "-r", "-t", "-z", "--full-tree", sha) } catch { fingerprintCache.set(sha, null); return null }
  const entries = new Map<string, string>()
  const children = new Map<string, string[]>()
  for (const line of out.split("\0")) {
    if (!line) continue
    const tab = line.indexOf("\t")
    const [, type, id] = line.slice(0, tab).split(" ")
    const file = line.slice(tab + 1)
    entries.set(file, type === "tree" ? "dir" : id!)
    const parent = path.dirname(file) === "." ? "" : path.dirname(file)
    ;(children.get(parent) ?? children.set(parent, []).get(parent)!).push(path.basename(file))
  }
  const install = [...entries].filter(([f]) => f === "pnpm-lock.yaml" || f === "pnpm-workspace.yaml" || f.startsWith("patches/")).map(([f, id]) => `${f}=${id}`).join("\n")
  const workflow = [...entries].filter(([f]) => f === ".github/workflows/check.yml" || f.startsWith(".github/actions/")).map(([f, id]) => `${f}=${id}`).join("\n")
  const result = new Map<string, string>()
  for (const sets of collections) for (const [job, read] of sets) {
    const h = createHash("sha256").update(workflow)
    if (read.lockfile) h.update(install)
    for (const f of read.files) h.update(`\0f${f}=${entries.get(f) ?? "-"}`)
    for (const d of read.dirs) h.update(`\0d${d}=${children.get(d)?.sort().join("/") ?? "-"}`)
    result.set(`${collections.indexOf(sets)}:${job}`, h.digest("hex").slice(0, 24))
  }
  fingerprintCache.set(sha, result)
  return result
}
/** Whether `job`'s result at `a` still holds at `b`: both traced and the fingerprints match. */
const holds = (sets: Map<string, ReadSet>, job: string, a: string, b: string): boolean => {
  if (a === b) return true
  if (!sets.has(job)) return false
  const key = `${collections.indexOf(sets)}:${job}`
  const [fa, fb] = [fingerprints(a)?.get(key), fingerprints(b)?.get(key)]
  return fa !== undefined && fa === fb
}
const changedInput = (sets: Map<string, ReadSet>, job: string, a: string, b: string) => holds(sets, job, a, b) ? undefined : "changed"
const changes = (a: string, b: string) => fingerprints(a) && fingerprints(b)

// --spot a,b,c: what a trace cache would do for these pushes in order, job by job (the spot-check's
// prediction). A record is replaced only when the job runs.
if (values.spot) {
  const shas = values.spot.split(",")
  const out: Record<string, string[]> = {}
  for (const job of traced.sets.keys()) {
    if (job.includes(" [")) continue
    let recorded = shas[0]!
    out[job] = ["run (no record)", ...shas.slice(1).map(sha => {
      if (holds(traced.sets, job, recorded, sha)) return "hit"
      recorded = sha
      return "miss"
    })]
  }
  console.log(JSON.stringify(out, null, 1))
  process.exit(0)
}

// ── GitHub's week ────────────────────────────────────────────────────────────
const t = (s?: string | null) => (s ? Date.parse(s) : NaN)
const min = (ms: number) => Math.round(ms / 600) / 100
const pct = (n: number, d: number) => d ? `${(100 * n / d).toFixed(1)}%` : "–"
const median = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.floor(s.length / 2)]! : 0 }
const runs = fs.readFileSync(values.runs!, "utf8").trim().split("\n").map(l => JSON.parse(l))
  .filter(r => r.status === "completed" && r.event !== "workflow_dispatch").sort((a, b) => a.created.localeCompare(b.created))
interface GhJob { readonly sha: string; readonly branch: string; readonly event: string; readonly name: string; readonly conclusion: string | null; readonly started: number; readonly completed: number; readonly busy: number }
const jobsOf = (r: any): GhJob[] => r.jobs.filter((j: any) => j.name !== "Types").map((j: any) => ({ sha: r.sha, branch: r.branch, event: r.event, name: j.name, conclusion: j.conclusion,
  started: t(j.started), completed: t(j.completed), busy: j.started && j.completed ? t(j.completed) - t(j.started) : 0 }))
const typical = new Map<string, number>()
{
  const by = new Map<string, number[]>()
  for (const r of runs) for (const j of jobsOf(r)) if (j.conclusion === "success") (by.get(j.name) ?? by.set(j.name, []).get(j.name)!).push(j.busy)
  for (const [k, v] of by) typical.set(k, median(v))
}
/** Every green job of the week, by job name: (commit, when it finished). Cancelled runs' finished jobs too. */
const green = new Map<string, Array<{ sha: string; at: number; branch: string }>>()
for (const r of runs) for (const j of jobsOf(r)) if (j.conclusion === "success") (green.get(j.name) ?? green.set(j.name, []).get(j.name)!).push({ sha: j.sha, at: j.completed, branch: j.branch })

const pilot = JSON.parse(fs.readFileSync(path.join(here, "data", "pilot.json"), "utf8")).pilot as Array<{ number: number; branch: string; shas: string[]; mergeCommit: string }>
const pilotShas = new Set(pilot.flatMap(p => [...p.shas, p.mergeCommit]))
const pilotRuns = runs.filter(r => pilotShas.has(r.sha))

/** A job's GitHub-green result, finished before `at`, from another commit, still valid for b. */
const reusable = (sets: Map<string, ReadSet>, job: string, b: string, branch: string, at: number, from = green.get(job) ?? []) => {
  for (const x of from) if (x.at < at && x.sha !== b && holds(sets, job, x.sha, b)) return x
  return undefined
}

// ── L2a: GitHub cancelled a run; which in-flight jobs would keep running? ─────
function supersede(sets: Map<string, ReadSet>, scope: any[]) {
  const out = { cancelledRuns: 0, inFlight: 0, kept: 0, inFlightMinutes: 0, keptMinutes: 0, finishedGreen: 0, finishedGreenStillValid: 0, finishedGreenMinutes: 0, finishedGreenValidMinutes: 0, byJob: {} as Record<string, [number, number]> }
  for (const a of scope.filter(r => r.conclusion === "cancelled")) {
    const next = runs.find(r => r.branch === a.branch && r.event === a.event && r.sha !== a.sha && r.created > a.created)
    if (!next) continue
    out.cancelledRuns++
    for (const j of jobsOf(a)) {
      const valid = changedInput(sets, j.name, a.sha, next.sha) === undefined
      if (j.conclusion === "cancelled" && j.busy > 0) {
        out.inFlight++; out.inFlightMinutes += j.busy
        const s = (out.byJob[j.name] ??= [0, 0]); s[1]++
        if (valid) { out.kept++; out.keptMinutes += j.busy; s[0]++ }
      } else if (j.conclusion === "success") {
        out.finishedGreen++; out.finishedGreenMinutes += j.busy
        if (valid) { out.finishedGreenStillValid++; out.finishedGreenValidMinutes += j.busy }
      }
    }
  }
  return out
}

// ── L2b: each job GitHub ran: could a green result from an earlier commit stand in? ──
function reuse(sets: Map<string, ReadSet>, scope: any[]) {
  const out = { runs: scope.length, jobs: 0, hits: 0, minutes: 0, hitMinutes: 0, byJob: {} as Record<string, [number, number, number, number]>, byEvent: {} as Record<string, [number, number]> }
  for (const b of scope) for (const j of jobsOf(b)) {
    const hit = reusable(sets, j.name, b.sha, b.branch, t(b.created))
    const s = (out.byJob[j.name] ??= [0, 0, 0, 0]), e = (out.byEvent[b.event] ??= [0, 0])
    out.jobs++; out.minutes += j.busy; s[1]++; s[3] += j.busy; e[1]++
    if (hit) { out.hits++; out.hitMinutes += j.busy; s[0]++; s[2] += j.busy; e[0]++ }
  }
  return out
}

// ── L2c: a merge commit on main: could its jobs reuse the PR's green results? ─
function prToMain(sets: Map<string, ReadSet>) {
  const merged = JSON.parse(fs.readFileSync(path.join(here, "data", "merged-prs.json"), "utf8")) as Array<{ number: number; headRefName: string; mergeCommit: { oid: string } }>
  const mainJobs = [...new Set(runs.filter(r => r.event === "push").flatMap(r => jobsOf(r).map(j => j.name)))]
  const out = { prs: 0, sameTree: 0, allReusable: 0, allTracedReusable: 0, allReusableOrMain: 0, jobs: 0, hits: 0, hitsOrMain: 0, minutes: 0, hitMinutes: 0, byJob: {} as Record<string, [number, number]> }
  for (const pr of merged) {
    const m = pr.mergeCommit.oid
    const prRuns = runs.filter(r => r.event === "pull_request" && r.branch === pr.headRefName)
    const lastGreen = prRuns.filter(r => r.conclusion === "success").at(-1)
    if (!lastGreen || !changes(lastGreen.sha, m)) continue
    out.prs++
    const tree = (sha: string) => git("rev-parse", `${sha}^{tree}`).trim()
    if (tree(lastGreen.sha) === tree(m)) out.sameTree++
    const prGreen = new Map<string, Array<{ sha: string; at: number; branch: string }>>()
    for (const r of prRuns) for (const j of jobsOf(r)) if (j.conclusion === "success") (prGreen.get(j.name) ?? prGreen.set(j.name, []).get(j.name)!).push({ sha: r.sha, at: 0, branch: "main" })
    const mainRun = runs.find(r => r.event === "push" && r.sha === m)
    const names = mainRun ? jobsOf(mainRun).map(j => j.name) : mainJobs
    let all = true, allTraced = true, allOrMain = true
    for (const name of names) {
      const busy = mainRun ? jobsOf(mainRun).find(j => j.name === name)!.busy : typical.get(name) ?? 0
      const fromPr = (prGreen.get(name) ?? []).some(x => changedInput(sets, name, x.sha, m) === undefined)
      // Or a green result on main before the merge (GitHub's main runs, mostly cancelled).
      const at = t(mainRun?.created) || Infinity
      const fromMain = fromPr || !!reusable(sets, name, m, "main", at, (green.get(name) ?? []).filter(x => x.branch === "main"))
      const s = (out.byJob[name] ??= [0, 0]); s[1]++
      out.jobs++; out.minutes += busy
      if (fromPr) { out.hits++; out.hitMinutes += busy; s[0]++ } else { all = false; if (sets.has(name)) allTraced = false }
      if (fromMain) out.hitsOrMain++; else allOrMain = false
    }
    if (all) out.allReusable++
    if (allTraced) out.allTracedReusable++
    if (allOrMain) out.allReusableOrMain++
  }
  return out
}

// ── L2 combined: replay the pilot's pushes with reuse + supersede, at real push times ──
// Per job: a store of green results (GitHub's, for commits outside the pilot; the simulation's
// own, for pilot commits), and at most one execution in flight per branch. A new push cancels an
// in-flight execution only when the push changed its inputs. main never cancels.
function simulate(sets: Map<string, ReadSet>, expand: (name: string) => Array<{ name: string; share: number; setup?: number; shared?: number }>, grouped = 0) {
  const events = pilotRuns.map(r => ({ run: r, at: t(r.created) })).sort((a, b) => a.at - b.at)
  interface Exec { sha: string; branch: string; start: number; end: number; green: boolean; cancelledAt?: number }
  const execs = new Map<string, Exec[]>()
  const inflight = new Map<string, Exec>()
  const decisions = new Map<string, Record<string, "run" | "reuse" | "keep">>()
  const out = { pushes: events.length, checks: 0, reused: 0, kept: 0, ran: 0, cancelled: 0, githubMinutes: 0, effectCiMinutes: 0, wastedMinutes: 0, byJob: {} as Record<string, { checks: number; reused: number; kept: number; ran: number }> }
  for (const { run, at } of events) {
    for (const j of jobsOf(run)) {
      out.githubMinutes += j.busy
      const duration = (j.conclusion === "success" || j.conclusion === "failure") && j.busy ? j.busy : typical.get(j.name) ?? 0
      const subs = expand(j.name)
      let groupRan = false
      for (const sub of subs) {
        const name = sub.name
        const s = (out.byJob[name] ??= { checks: 0, reused: 0, kept: 0, ran: 0 })
        out.checks++; s.checks++
        const decide = (d: "run" | "reuse" | "keep") => { (decisions.get(run.sha) ?? decisions.set(run.sha, {}).get(run.sha)!)[name] = d }
        const key = `${run.branch}\0${name}`
        const running = inflight.get(key)
        const live = running && running.end > at && running.cancelledAt === undefined ? running : undefined
        const keep = live && changedInput(sets, name, live.sha, run.sha) === undefined
        if (live && !keep && run.branch !== "main") { live.cancelledAt = at; out.cancelled++; inflight.delete(key) }
        const store = [
          ...(green.get(j.name) ?? []).filter(x => !pilotShas.has(x.sha)).map(x => ({ ...x })),
          ...(execs.get(name) ?? []).filter(e => e.green && e.cancelledAt === undefined).map(e => ({ sha: e.sha, at: e.end, branch: e.branch })),
        ]
        if (reusable(sets, name, run.sha, run.branch, at, store)) { out.reused++; s.reused++; decide("reuse"); continue }
        if (keep) { out.kept++; s.kept++; decide("keep"); continue }
        const exec: Exec = { sha: run.sha, branch: run.branch, start: at, end: at + (sub.setup ?? 0) + Math.max(0, duration - (sub.shared ?? 0)) * sub.share, green: j.conclusion !== "failure" }
        ;(execs.get(name) ?? execs.set(name, []).get(name)!).push(exec)
        inflight.set(key, exec)
        out.ran++; s.ran++; decide("run")
        groupRan = true
      }
      // Grouped: the changed projects of one job run together, in one Container: one setup.
      if (grouped && subs.length > 1 && groupRan) (execs.get(`${j.name} (setup)`) ?? execs.set(`${j.name} (setup)`, []).get(`${j.name} (setup)`)!)
        .push({ sha: run.sha, branch: run.branch, start: at, end: at + grouped, green: false })
    }
  }
  const minutesByJob: Record<string, number> = {}
  for (const [name, list] of execs) for (const e of list) {
    const spent = (e.cancelledAt ?? e.end) - e.start
    const job = name.replace(/ \[.*\]$| \(setup\)$/, "")
    minutesByJob[job] = (minutesByJob[job] ?? 0) + spent
    out.effectCiMinutes += spent
    if (e.cancelledAt !== undefined) out.wastedMinutes += spent
  }
  return { decisions, ...out, minutesByJob: Object.fromEntries(Object.entries(minutesByJob).map(([k, v]) => [k, min(v)])), githubMinutes: min(out.githubMinutes), effectCiMinutes: min(out.effectCiMinutes), wastedMinutes: min(out.wastedMinutes),
    skipped: pct(out.githubMinutes - out.effectCiMinutes, out.githubMinutes) }
}

const whole = (name: string) => [{ name, share: 1 }]
/** L3: Test (Node), Test (Deno) and Test (Bun) as one check per vitest project. Each pays the
 * job's own setup again (checkout, install, pre-pull: 22–29s on GitHub for 0029d511, so 30s) and
 * takes its share of the rest, by the project's locally traced time. */
const splitSetup = 30_000
/** `perCheck`: each project check pays the setup; otherwise the job's changed projects share one (the `grouped` setup). */
const split = (sets: Map<string, ReadSet>, perCheck = true) => (name: string) => {
  const parts = [...sets.values()].filter(r => r.job.startsWith(`${name} [`))
  if (!["Test (Node)", "Test (Deno)", "Test (Bun)"].includes(name) || !parts.length) return whole(name)
  const total = parts.reduce((s, r) => s + r.seconds, 0)
  return parts.map(r => ({ name: r.job, share: r.seconds / total, setup: perCheck ? splitSetup : 0, shared: splitSetup }))
}

const fmt = (o: any) => JSON.parse(JSON.stringify(o, (k, v) => typeof v === "number" && /inutes$/.test(k) ? min(v) : v))
const report: any = {
  traceCommit: path.basename(tracesDir).replace(".jsonl.gz", ""),
  traced: [...traced.sets.keys()].filter(k => !k.includes(" [")).sort(),
  untraced: traced.untraced,
  bunReadsBorrowedFrom: traced.borrowed,
  L2a_supersede: { pilot: fmt(supersede(traced.sets, pilotRuns)), week: fmt(supersede(traced.sets, runs.filter(r => r.event === "pull_request"))) },
  L2b_reuse: { pilot: fmt(reuse(traced.sets, pilotRuns)), week: fmt(reuse(traced.sets, runs)) },
  L2c_prToMain: fmt(prToMain(traced.sets)),
}
// The same replay model with nothing reusable: every push runs every job, cancelled only by the next push.
// Savings are measured against it, so the model's own error cancels out.
const { decisions: _none, byJob: _noneByJob, ...baseline } = simulate(new Map(), whole)
const { decisions: l2, ...l2Combined } = simulate(traced.sets, whole)
report.L2_combined = { baseline, ...l2Combined, skippedVsBaseline: pct(baseline.effectCiMinutes - l2Combined.effectCiMinutes, baseline.effectCiMinutes) }
let l3: typeof l2 | undefined
if (values.split) {
  const expand = split(traced.sets)
  const { decisions, ...combined } = simulate(traced.sets, expand)
  const { decisions: groupedDecisions, ...groupedRun } = simulate(traced.sets, split(traced.sets, false), splitSetup)
  l3 = groupedDecisions
  report.L3 = {
    grouped: { ...groupedRun, skippedVsBaseline: pct(baseline.effectCiMinutes - groupedRun.effectCiMinutes, baseline.effectCiMinutes) },
    projects: Object.fromEntries(["Test (Node)", "Test (Deno)", "Test (Bun)"].map(n => [n, expand(n).length])),
    untracedProjects: Object.fromEntries(Object.entries(traced.untraced).filter(([k]) => k.includes(" ["))),
    combined: { ...combined, skippedVsBaseline: pct(baseline.effectCiMinutes - combined.effectCiMinutes, baseline.effectCiMinutes) },
  }
}
// Why a job misses between consecutive pushes of a pilot PR: the first kind of input the diff touched.
{
  const why: Record<string, Record<string, number>> = {}
  for (const pr of pilot) for (let i = 1; i < pr.shas.length; i++) {
    const [a, b] = [pr.shas[i - 1]!, pr.shas[i]!]
    const fields = git("diff", "--name-status", "--no-renames", "-z", a, b).split("\0").filter(Boolean)
    const files: string[] = [], dirs = new Set<string>()
    for (let k = 0; k + 1 < fields.length; k += 2) {
      files.push(fields[k + 1]!)
      if (fields[k] === "A" || fields[k] === "D") for (let d = path.dirname(fields[k + 1]!); ; d = path.dirname(d)) { dirs.add(d === "." ? "" : d); if (d === ".") break }
    }
    for (const [job, read] of traced.sets) {
      if (job.includes(" [")) continue
      const w = (why[job] ??= { pairs: 0, unchanged: 0, "check.yml": 0, install: 0, "a file it read": 0, "a folder it listed": 0 })
      w.pairs!++
      if (files.some(f => f === ".github/workflows/check.yml" || f.startsWith(".github/actions/"))) w["check.yml"]!++
      else if (read.lockfile && files.some(f => f === "pnpm-lock.yaml" || f === "pnpm-workspace.yaml" || f.startsWith("patches/"))) w.install!++
      else if (files.some(f => read.files.has(f))) w["a file it read"]!++
      else if ([...dirs].some(d => read.dirs.has(d))) w["a folder it listed"]!++
      else w.unchanged!++
    }
  }
  report.whyMissedOnConsecutivePushes = why
}
if (values.predictions) {
  // For the homepage: every pilot commit, and what each job (or vitest project) would do.
  const allTraces = readTraces(tracesDir)
  const jobNames = [...new Set(pilotRuns.flatMap(r => jobsOf(r).map(j => j.name)))]
  const label = (name: string) => name.replace(/^(.*) \[(.*)\]$/, "$1/$2")
  const commits = pilot.flatMap(pr => {
    const prRuns = runs.filter(r => r.event === "pull_request" && r.branch === pr.branch)
    const lastGreen = prRuns.filter(r => r.conclusion === "success").at(-1)?.sha ?? pr.shas.at(-1)
    return [...pr.shas.map((sha, i) => ({ sha, kind: "push", parent: i ? pr.shas[i - 1] : null })), { sha: pr.mergeCommit, kind: "merge", parent: lastGreen }]
      .map(c => ({ sha: c.sha, pr: pr.number, branch: c.kind === "merge" ? "main" : pr.branch, kind: c.kind, parent: c.parent,
        // GitHub's run of this commit: how it ended, and how many jobs started (0: cancelled before any did).
        github: (run => run ? { conclusion: run.conclusion, jobs: jobsOf(run).filter(j => j.started).length } : null)(pilotRuns.find(r => r.sha === c.sha)),
        levels: { L2: l2.get(c.sha) ?? {}, ...(l3 ? { L3: Object.fromEntries(Object.entries(l3.get(c.sha) ?? {}).map(([k, v]) => [label(k), v])) } : {}) } }))
  })
  fs.writeFileSync(values.predictions, JSON.stringify({
    method: `Read sets traced with effect-ci-trace (fspy) in Docker on a Mac (linux/arm64, the replay's toolchain), one run of each job at ${report.traceCommit}; predicted, not run`,
    traceCommit: allTraces[0]?.sha,
    jobs: Object.fromEntries(jobNames.map(name => {
      return [name, { traced: traced.sets.has(name), reads: traced.sets.get(name)?.files.size ?? 0, ...(traced.borrowed[name] ? { plusReadsOf: traced.borrowed[name] } : {}) }]
    })),
    ...(l3 ? { projects: Object.fromEntries(allTraces.filter(t => t.job.includes(" [")).map(t => [label(t.job), { traced: traced.sets.has(t.job), reads: traced.sets.get(t.job)?.files.size ?? 0, seconds: Math.round(t.seconds) }])) } : {}),
    commits,
  }) + "\n")
}
if (other) {
  // Read-set stability: the same jobs traced at another commit. Do the predictions agree?
  const stability: Record<string, unknown> = {}
  for (const [job, b] of other.sets) {
    const a = traced.sets.get(job)
    if (!a) continue
    const onlyA = [...a.files].filter(f => !b.files.has(f)).length, onlyB = [...b.files].filter(f => !a.files.has(f)).length
    const both = a.files.size - onlyA
    let agree = 0, disagree = 0
    for (const r of pilotRuns.filter(r => r.event === "pull_request")) {
      const prev = runs.filter(x => x.branch === r.branch && x.created < r.created).at(-1)
      if (!prev) continue
      const [x, y] = [changedInput(traced.sets, job, prev.sha, r.sha) === undefined, changedInput(other.sets, job, prev.sha, r.sha) === undefined]
      x === y ? agree++ : disagree++
    }
    stability[job] = { filesA: a.files.size, filesB: b.files.size, onlyA, onlyB, jaccard: +(both / (a.files.size + onlyB)).toFixed(3), dirsA: a.dirs.size, dirsB: b.dirs.size,
      pushPairDecisions: { agree, disagree } }
  }
  report.stability = { against: path.basename(values.compare).replace(".jsonl.gz", ""), jobs: stability }
}
console.log(JSON.stringify(report, null, 1))
