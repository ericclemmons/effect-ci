#!/usr/bin/env node
// Markdown tables for the README's "What effect-ci would skip", from data/skips.json and the traces.
//   node scripts/skips-tables.ts data/skips.json data/traces/<sha12>
import fs from "node:fs"
import path from "node:path"
import zlib from "node:zlib"

const [file, tracesDir] = process.argv.slice(2)
const r = JSON.parse(fs.readFileSync(file!, "utf8"))
const pct = (n: number, d: number) => d ? `${Math.round(100 * n / d)}%` : "–"
const n = (x: number) => Math.round(x).toLocaleString("en-US")
const table = (head: string[], rows: Array<Array<string | number>>) =>
  [`| ${head.join(" | ")} |`, `|${head.map((_, i) => i ? "---:" : "---").join("|")}|`, ...rows.map(row => `| ${row.join(" | ")} |`)].join("\n")
const out: string[] = []
const h = (title: string) => out.push(`\n#### ${title}\n`)

h("Read sets (measured locally)")
const traces = tracesDir!.endsWith(".jsonl.gz")
  ? zlib.gunzipSync(fs.readFileSync(tracesDir!)).toString("utf8").trim().split("\n").map(line => JSON.parse(line))
  : fs.readdirSync(tracesDir!).filter(f => f.endsWith(".json") && !f.startsWith("_")).map(f => JSON.parse(fs.readFileSync(path.join(tracesDir!, f), "utf8")))
const jobs = traces.filter(t => !t.job.includes(" [")).sort((a, b) => a.job.localeCompare(b.job))
out.push(table(["job", "traced run", "files read", "folders listed", "note"], jobs.map(t => [t.job,
  t.exitCode ? `**untraced** (exit ${t.exitCode})` : `${Math.round(t.seconds)}s`, t.exitCode ? "–" : n(t.files.length), t.exitCode ? "–" : n(t.dirs.length),
  r.bunReadsBorrowedFrom?.[t.job] ? `plus ${r.bunReadsBorrowedFrom[t.job]}'s reads` : t.exitCode === 137 ? "out of memory in the 8 GB Docker VM: always runs" : ""])))

h("L2a: supersede by inputs (predicted from traces)")
const a = r.L2a_supersede
out.push(table(["GitHub cancelled a PR run because a newer push arrived", "pilot", "whole week"], [
  ["cancelled runs", a.pilot.cancelledRuns, n(a.week.cancelledRuns)],
  ["jobs killed in flight", a.pilot.inFlight, n(a.week.inFlight)],
  ["**…whose inputs the new push didn't change: keep running**", `**${a.pilot.kept} (${pct(a.pilot.kept, a.pilot.inFlight)})**`, `**${n(a.week.kept)} (${pct(a.week.kept, a.week.inFlight)})**`],
  ["runner minutes spent on killed jobs", n(a.pilot.inFlightMinutes), n(a.week.inFlightMinutes)],
  ["**…no longer thrown away**", `**${n(a.pilot.keptMinutes)} (${pct(a.pilot.keptMinutes, a.pilot.inFlightMinutes)})**`, `**${n(a.week.keptMinutes)} (${pct(a.week.keptMinutes, a.week.inFlightMinutes)})**`],
  ["jobs that had already finished green", a.pilot.finishedGreen, n(a.week.finishedGreen)],
  ["…still valid for the new push", `${a.pilot.finishedGreenStillValid} (${pct(a.pilot.finishedGreenStillValid, a.pilot.finishedGreen)})`, `${n(a.week.finishedGreenStillValid)} (${pct(a.week.finishedGreenStillValid, a.week.finishedGreen)})`],
  ["…their minutes", `${n(a.pilot.finishedGreenValidMinutes)} of ${n(a.pilot.finishedGreenMinutes)}`, `${n(a.week.finishedGreenValidMinutes)} of ${n(a.week.finishedGreenMinutes)}`],
]))

h("L2b: reuse by inputs (predicted from traces)")
const b = r.L2b_reuse
out.push(table(["every job GitHub ran", `pilot (${b.pilot.runs} runs)`, `whole week (${n(b.week.runs)} runs)`], [
  ["jobs", n(b.pilot.jobs), n(b.week.jobs)],
  ["**an earlier green result still holds**", `**${n(b.pilot.hits)} (${pct(b.pilot.hits, b.pilot.jobs)})**`, `**${n(b.week.hits)} (${pct(b.week.hits, b.week.jobs)})**`],
  ["GitHub runner minutes", n(b.pilot.minutes), n(b.week.minutes)],
  ["**…on jobs that could have been skipped**", `**${n(b.pilot.hitMinutes)} (${pct(b.pilot.hitMinutes, b.pilot.minutes)})**`, `**${n(b.week.hitMinutes)} (${pct(b.week.hitMinutes, b.week.minutes)})**`],
]))
out.push("\nBy job (whole week; a hit is a job whose inputs match a green result GitHub already had):\n")
out.push(table(["job", "hits", "hit rate", "minutes skipped", "of"], Object.entries(b.week.byJob as Record<string, number[]>)
  .sort((x, y) => y[1][2]! - x[1][2]!).map(([job, [hits, total, hitMs, ms]]) => [job, `${hits}/${total}`, pct(hits!, total!), n(hitMs! / 60000), n(ms! / 60000)])))

h("L2c: a merge commit on main reuses its PR's results (predicted from traces)")
const c = r.L2c_prToMain
out.push(table(["merged PRs with a green PR run", n(c.prs)], [
  ["merge commit has the PR's last green **tree** (tree reuse)", c.sameTree],
  ["every job's inputs match one of the PR's green results", c.allReusable],
  ["**every traced job's inputs match** (Build and Bundle still run)", `**${c.allTracedReusable}**`],
  ["jobs on those merge commits", n(c.jobs)],
  ["…reusable from the PR", `${n(c.hits)} (${pct(c.hits, c.jobs)})`],
  ["…reusable from the PR or an earlier green `main` run", `${n(c.hitsOrMain)} (${pct(c.hitsOrMain, c.jobs)})`],
  ["runner minutes of those `main` jobs", `${n(c.hitMinutes)} of ${n(c.minutes)} skipped (${pct(c.hitMinutes, c.minutes)})`],
]))
out.push("\n" + table(["job", "merges it could skip"], Object.entries(c.byJob as Record<string, number[]>).sort((x, y) => y[1][0]! - x[1][0]!)
  .map(([job, [hits, total]]) => [job, `${hits}/${total}`])))

h("L2: the pilot replayed with reuse and supersede (predicted from traces)")
const s = r.L2_combined, l3 = r.L3?.combined, l3g = r.L3?.grouped
const row = (label: string, x: any) => [label, n(x.checks), n(x.reused), n(x.kept), n(x.ran), n(x.cancelled), n(x.effectCiMinutes)]
out.push(table(["the pilot's 197 runs, at real push times", "checks", "reused", "kept running", "ran", "cancelled", "runner minutes"], [
  ["GitHub (measured)", n(s.checks), "–", "–", n(s.checks), "–", n(s.githubMinutes)],
  ["model, nothing reusable", ...row("", s.baseline).slice(1)],
  ["**L2: whole jobs**", ...row("", s).slice(1)],
  ...(l3 ? [["L3: one check per vitest project, each in its own Container", ...row("", l3).slice(1)],
    ["**L3: one check per vitest project, the changed ones run together**", ...row("", l3g).slice(1)]] : []),
]))
out.push(`\nAgainst the model with nothing reusable, L2 skips **${s.skippedVsBaseline}** of the runner minutes${l3 ? `, L3 **${l3g.skippedVsBaseline}** (${l3.skippedVsBaseline} with a Container per project)` : ""}.`)
if (r.L3) out.push(`L3 splits Test (Node), Test (Deno) and Test (Bun) into ${Object.entries(r.L3.projects).map(([k, v]) => `${v} (${k.replace("Test ", "")})`).join(", ")} checks.`)
if (l3) {
  out.push("\nThe three test jobs, as whole jobs and per project:\n")
  const parts = (prefix: string) => Object.entries(l3g.byJob as Record<string, any>).filter(([k]) => k.startsWith(`${prefix} [`))
  out.push(table(["job", "L2: reused or kept", "L3: project checks reused or kept"], ["Test (Node)", "Test (Deno)", "Test (Bun)"].map(job => {
    const whole = s.byJob[job]
    const p = parts(job).reduce((t, [, v]) => ({ checks: t.checks + v.checks, hit: t.hit + v.reused + v.kept }), { checks: 0, hit: 0 })
    return [job, `${whole.reused + whole.kept}/${whole.checks} (${pct(whole.reused + whole.kept, whole.checks)})`, `${p.hit}/${p.checks} (${pct(p.hit, p.checks)})`]
  })))
}

h("Why a job reruns between consecutive pushes (predicted from traces)")
const w = r.whyMissedOnConsecutivePushes as Record<string, Record<string, number>>
const keys = ["unchanged", "a file it read", "a folder it listed", "install", "check.yml"]
out.push(table(["job (157 consecutive push pairs)", ...keys], Object.entries(w).sort((x, y) => y[1].unchanged! - x[1].unchanged!).map(([job, v]) => [job, ...keys.map(k => v[k] ?? 0)])))

if (r.stability) {
  h(`Read-set stability: ${r.traceCommit} vs ${r.stability.against} (measured locally)`)
  out.push(table(["job", "files read", "only at one", "Jaccard", "consecutive-push decisions that agree"], Object.entries(r.stability.jobs as Record<string, any>).map(([job, x]) =>
    [job, `${n(x.filesA)} / ${n(x.filesB)}`, `${n(x.onlyA)} / ${n(x.onlyB)}`, x.jaccard, `${x.pushPairDecisions.agree}/${x.pushPairDecisions.agree + x.pushPairDecisions.disagree}`])))
}
console.log(out.join("\n"))
