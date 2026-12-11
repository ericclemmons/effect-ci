// Collects the GitHub Actions baseline for a repo's workflow over a window:
// every run (event, head sha/branch, timing) and every job (runner, queue, duration, steps).
// Usage: node collect-github.ts Effect-TS/effect check.yml 2026-12-03 out.jsonl
import { execFile } from "node:child_process"
import { appendFileSync, existsSync, readFileSync } from "node:fs"
import { promisify } from "node:util"

const [repo, workflow, since, out] = process.argv.slice(2)
const run = promisify(execFile)
const gh = async (path: string, tries = 5): Promise<any> => {
  try {
    return JSON.parse((await run("gh", ["api", path], { maxBuffer: 1 << 28 })).stdout)
  } catch (error) {
    if (tries <= 1) throw error
    await new Promise((resolve) => setTimeout(resolve, 3000))
    return gh(path, tries - 1)
  }
}
const done = new Set(existsSync(out) ? readFileSync(out, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l).id) : [])

const collect = async (r: any) => {
  const jobs = []
  for (let jp = 1; ; jp++) {
    const res = await gh(`repos/${repo}/actions/runs/${r.id}/attempts/${r.run_attempt}/jobs?per_page=100&page=${jp}`)
    jobs.push(...res.jobs)
    if (res.jobs.length < 100) break
  }
  appendFileSync(out, JSON.stringify({
    id: r.id, event: r.event, branch: r.head_branch, sha: r.head_sha, attempt: r.run_attempt,
    status: r.status, conclusion: r.conclusion, created: r.created_at, started: r.run_started_at, updated: r.updated_at,
    prs: r.pull_requests.map((p: any) => p.number), actor: r.actor?.login,
    jobs: jobs.map((j: any) => ({ name: j.name, conclusion: j.conclusion, created: j.created_at, started: j.started_at, completed: j.completed_at, labels: j.labels, runner: j.runner_group_name,
      steps: j.steps?.map((s: any) => ({ name: s.name, conclusion: s.conclusion, started: s.started_at, completed: s.completed_at })) })),
  }) + "\n")
}

// The runs listing stops at 1,000 results, so walk the window one day at a time.
for (let day = new Date(since); day <= new Date(); day = new Date(day.getTime() + 86_400_000)) {
  const date = day.toISOString().slice(0, 10)
  for (let page = 1; ; page++) {
    const { workflow_runs } = await gh(`repos/${repo}/actions/workflows/${workflow}/runs?created=${date}&per_page=100&page=${page}`)
    if (workflow_runs.length === 0) break
    const todo = workflow_runs.filter((r: any) => !done.has(r.id))
    for (let i = 0; i < todo.length; i += 10) await Promise.all(todo.slice(i, i + 10).map(collect))
    process.stderr.write(`${date} page ${page}\n`)
  }
}
