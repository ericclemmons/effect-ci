// Picks pilot PRs merged in the window, in proportion to who opened them: agent PRs
// (agent/* branches, two thirds of Effect's merges) and human PRs (one per author).
// Within each group it spreads across push counts and keeps PRs that failed first.
// The release PR (Version Packages) is left out.
// Usage: node pick-pilot.ts data/merged-prs.json data/github-check-runs.jsonl 20 > data/pilot.json
import { readFileSync } from "node:fs"
const [prsFile, runsFile, count] = process.argv.slice(2)
const prs = JSON.parse(readFileSync(prsFile, "utf8"))
const runs = readFileSync(runsFile, "utf8").trim().split("\n").map((l) => JSON.parse(l))
const pushRuns = runs.filter((r) => r.event === "push" && r.branch === "main")
const rows = prs.map((pr: any) => {
  const own = runs.filter((r) => r.event === "pull_request" && r.branch === pr.headRefName).sort((a, b) => a.created.localeCompare(b.created))
  const main = pushRuns.find((r) => r.sha === pr.mergeCommit?.oid)
  return { number: pr.number, author: pr.author.login, title: pr.title, branch: pr.headRefName, mergedAt: pr.mergedAt,
    size: pr.additions + pr.deletions, pushes: [...new Set(own.map((r) => r.sha))].length,
    failed: own.some((r) => r.conclusion === "failure"), cancelled: own.filter((r) => r.conclusion === "cancelled").length,
    shas: [...new Set(own.map((r) => r.sha))], mergeCommit: pr.mergeCommit?.oid, mainRun: main ? { id: main.id, conclusion: main.conclusion } : null }
}).filter((r: any) => r.pushes > 0 && r.mergeCommit && r.title !== "Version Packages")
const agent = rows.filter((r: any) => r.branch.startsWith("agent/"))
const human = rows.filter((r: any) => !r.branch.startsWith("agent/"))
const byAuthor = new Map<string, any>()
for (const r of human) if (!byAuthor.has(r.author) || byAuthor.get(r.author).pushes < r.pushes) byAuthor.set(r.author, r)
// Even spread over push count: sort, then take every k-th; failed-first PRs are kept first.
const spread = (xs: any[], n: number) => {
  const failed = xs.filter((r) => r.failed).sort((a, b) => b.pushes - a.pushes).slice(0, Math.ceil(n / 3))
  const rest = xs.filter((r) => !failed.includes(r)).sort((a, b) => a.pushes - b.pushes)
  const k = rest.length / (n - failed.length)
  return [...failed, ...Array.from({ length: n - failed.length }, (_, i) => rest[Math.floor(i * k)])]
}
const n = Number(count)
const agentCount = Math.round((n * agent.length) / rows.length)
const pick = [...spread(agent, agentCount), ...spread([...byAuthor.values()], n - agentCount)]
console.log(JSON.stringify({ candidates: rows.length, agentPrs: agent.length, humanPrs: human.length, humanAuthors: byAuthor.size, pilot: pick }, null, 2))
