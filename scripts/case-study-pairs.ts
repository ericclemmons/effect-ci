// Case study: effect-ci's own checks on GitHub Actions vs the Effect CI host, for the
// same commits, during the transition (.github/workflows/transition-baseline.yml runs
// the checks on GitHub; monorepo.yml pushes the same commit to the host).
//
//   set -a; . ~/.config/effect-ci/effect-ci.env; set +a
//   node scripts/case-study-pairs.ts > apps/docs/src/case-study-effect-ci.json
//
// Each pair: the GitHub run (queue, jobs, per-check time from its log, reused checks)
// and the host run the bridge job followed (client-observed time, per-check time from
// the host's events, reused checks). Scenes replay the median pair of each kind in the
// landing page's Timeline/Terminal (the shape of apps/docs/src/run-replay.json).
import { execFileSync } from "node:child_process"

const repo = "ericclemmons/effect-ci"
const gh = (path: string) => JSON.parse(execFileSync("gh", ["api", path], { encoding: "utf8", maxBuffer: 256 << 20 }))
const ghLog = (job: number): string => {
  try { return execFileSync("gh", ["api", `repos/${repo}/actions/jobs/${job}/logs`], { encoding: "utf8", maxBuffer: 256 << 20 }) }
  catch { return "" }
}
const seconds = (from: string | number, to: string | number) => Math.round((new Date(to).getTime() - new Date(from).getTime()) / 100) / 10
const plain = (line: string) => line.replace(/\x1b\[[0-9;]*m/g, "").replace(/^\uFEFF/, "")
const stamped = (log: string) => log.split("\n").map(plain).flatMap(line => {
  const match = /^(\d{4}-\d\d-\d\dT[\d:.]+Z) ?(.*)$/.exec(line)
  return match ? [{ at: match[1]!, text: match[2]! }] : []
})
const median = (values: ReadonlyArray<number>) => {
  const sorted = [...values].sort((a, b) => a - b)
  return sorted.length ? sorted[Math.floor((sorted.length - 1) / 2)]! : 0
}

/** The summary block effect-ci prints: `✓ <step> [⚡ cached|↺ …] depends on …`. */
const summary = (lines: ReadonlyArray<{ text: string }>, prefix = "") => {
  const steps: Record<string, "ran" | "reused" | "failed"> = {}
  for (const { text } of lines) {
    const body = text.startsWith(prefix) ? text.slice(prefix.length).trim() : undefined
    const match = body && /^([✓✗])\s+(.+?)(\s+(⚡ cached|↺[^]*?|reused))?(\s+depends on .*|\s+after .*)?$/.exec(body)
    if (!match) continue
    const name = match[2]!.replace(/\s+(⚡ cached|↺.*)$/, "")
    if (/^(gh\/|main |dogfood\/|Lockfile)/.test(name) || /: checks (passed|failed)$/.test(name)) continue
    steps[name] = match[1] === "✗" ? "failed" : match[4] || /⚡|↺/.test(body) ? "reused" : "ran"
  }
  return steps
}

/** Per-check time on GitHub: first to last `[<check>]` line of the execute job. */
const githubChecks = (lines: ReadonlyArray<{ at: string; text: string }>) => {
  const spans: Record<string, { start: string; end: string }> = {}
  for (const { at, text } of lines) {
    const match = /^\[([^\]]+)\] /.exec(text)
    if (!match) continue
    const span = spans[match[1]!] ??= { start: at, end: at }
    span.end = at
  }
  return Object.fromEntries(Object.entries(spans).map(([name, span]) => [name, seconds(span.start, span.end)]))
}

/** Per-check time on the host: its `command:["<check>",n]` / `file:["<check>",…]` steps. */
const hostChecks = async (runId: string) => {
  const { EFFECT_CI_REMOTE_URL: url, CF_ACCESS_CLIENT_ID: id, CF_ACCESS_CLIENT_SECRET: secret } = process.env
  if (!url || !id || !secret) return undefined
  const response = await fetch(`${url}/runs/${runId}/events`, { headers: { "CF-Access-Client-Id": id, "CF-Access-Client-Secret": secret } })
  if (!response.ok) return undefined
  const events = (await response.text()).split("\n").filter(Boolean).map(line => JSON.parse(line) as { type: string; timestamp: number; stepName?: string })
  const spans: Record<string, { start: number; end: number }> = {}
  for (const event of events) {
    const match = event.stepName && /^(?:command|file):\["([^"]+)"/.exec(event.stepName)
    if (!match || match[1] === "project workflow") continue
    const span = spans[match[1]!] ??= { start: event.timestamp, end: event.timestamp }
    span.start = Math.min(span.start, event.timestamp)
    span.end = Math.max(span.end, event.timestamp)
  }
  const first = events[0]?.timestamp ?? 0
  const last = events.at(-1)?.timestamp ?? first
  return { total: seconds(first, last), checks: Object.fromEntries(Object.entries(spans).map(([name, span]) => [name, seconds(span.start, span.end)])) }
}

type Run = { id: number; head_sha: string; event: string; head_branch: string; created_at: string; run_started_at: string; updated_at: string; conclusion: string; html_url: string }
const runs = (workflow: string): Run[] => gh(`repos/${repo}/actions/workflows/${workflow}/runs?per_page=100&status=completed`).workflow_runs
const jobs = (run: number) => gh(`repos/${repo}/actions/runs/${run}/jobs`).jobs as Array<{ id: number; name: string; started_at: string; completed_at: string; html_url: string }>

const baseline = runs("transition-baseline.yml").filter(run => run.conclusion === "success" || run.conclusion === "failure")
const bridge = runs("monorepo.yml")
const pairOf = async (github: Run, host: Run) => {
  const githubJobs = jobs(github.id)
  const execute = githubJobs.find(job => /execute/.test(job.name))
  const githubLines = execute ? stamped(ghLog(execute.id)) : []
  const bridgeJob = jobs(host.id)[0]
  const bridgeLines = bridgeJob ? stamped(ghLog(bridgeJob.id)) : []
  const remote = bridgeLines.filter(line => line.text.startsWith("remote: effect-ci: "))
  const runIds = [...new Set(remote.flatMap(line => /\/runs\/(\S+)/.exec(line.text)?.[1] ?? []))]
  const pushStart = bridgeLines.find(line => /effect-ci@\S+ push/.test(line.text))?.at
  const pushEnd = bridgeLines.findLast(line => /: checks (passed|failed)|landed|Error \[/.test(line.text))?.at
  const kind = github.event === "pull_request" ? "branch"
    : remote.some(line => /queued for main|checking \w+ on main/.test(line.text)) ? "queue" : "main"
  const hostRun = runIds.length ? await hostChecks(runIds.at(-1)!) : undefined
  return {
    sha: github.head_sha, kind, event: github.event, branch: github.head_branch,
    github: {
      url: github.html_url, conclusion: github.conclusion,
      queued: seconds(github.created_at, githubJobs.reduce((first, job) => job.started_at < first ? job.started_at : first, github.updated_at)),
      total: seconds(github.created_at, github.updated_at),
      jobs: Object.fromEntries(githubJobs.map(job => [job.name, seconds(job.started_at, job.completed_at)])),
      checks: githubChecks(githubLines),
      steps: summary(githubLines),
    },
    effect: {
      url: host.html_url, conclusion: host.conclusion, runs: runIds,
      total: pushStart && pushEnd ? seconds(pushStart, pushEnd) : undefined,
      host: hostRun?.total,
      checks: hostRun?.checks ?? {},
      steps: summary(remote, "remote: effect-ci: "),
    },
  }
}
const pairs: Array<Awaited<ReturnType<typeof pairOf>>> = []
for (const github of baseline) {
  const host = bridge.find(run => run.head_sha === github.head_sha && run.event === github.event)
  if (host) pairs.push(await pairOf(github, host))
}

const count = (steps: Record<string, string>, state: string) => Object.values(steps).filter(value => value === state).length
const kinds = ["branch", "queue", "main"] as const
console.log(JSON.stringify({
  source: "scripts/case-study-pairs.ts",
  repository: repo,
  window: { from: pairs.at(-1)?.sha, to: pairs[0]?.sha, n: pairs.length },
  summary: Object.fromEntries(kinds.map(kind => {
    const some = pairs.filter(pair => pair.kind === kind)
    return [kind, {
      n: some.length,
      median: { github: median(some.map(pair => pair.github.total)), effect: median(some.flatMap(pair => pair.effect.total ?? [])) },
      reused: { github: some.reduce((sum, pair) => sum + count(pair.github.steps, "reused"), 0), effect: some.reduce((sum, pair) => sum + count(pair.effect.steps, "reused"), 0) },
      ran: { github: some.reduce((sum, pair) => sum + count(pair.github.steps, "ran"), 0), effect: some.reduce((sum, pair) => sum + count(pair.effect.steps, "ran"), 0) },
    }]
  })),
  pairs,
}, null, 1))
