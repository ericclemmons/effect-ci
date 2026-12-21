#!/usr/bin/env node
// Runs and reports the Turbo split benchmark.
//
//   node bench.ts cloudflare --mode single --size 40x12 --runs 5 --revision <sha>
//   node bench.ts github --run <GitHub Actions run id>
//   node bench.ts report
//
// Cloudflare runs start Workflow instances on the deployed bench Worker (see
// alchemy.run.ts) through the Cloudflare API, with the `cf` login. Every run
// gets a new remote-cache team and `cache: false`, so it starts cold.
import { execFileSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { parseArgs } from "node:util"
import { cloudflareLogin } from "../../apps/effect-ci/cloudflare-login.ts"

const here = path.dirname(new URL(import.meta.url).pathname)
const resultsDirectory = path.join(here, "results")
// --snapshots every-action (reuseWorkspace: false) or when-needed (runner default): one Worker each.
let workflowName = "turbo-split-bench"
const workerUrl = () => `https://${workflowName}.ericclemmons.workers.dev`
const repository = "https://github.com/ericclemmons/effect-ci.git"

interface Step { readonly name: string; readonly start: string; readonly end: string | null; readonly output?: unknown }
interface Instance { readonly status: string; readonly start: string; readonly end: string | null; readonly steps: ReadonlyArray<Step>; readonly error?: unknown }

const ms = (value: string) => Date.parse(value)
const median = (values: ReadonlyArray<number>) => {
  const sorted = [...values].sort((a, b) => a - b)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2
}
/** Turbo's own "Time:" line, e.g. 739ms, 2.413s, 1m2.3s. */
const turboTime = (stdout: string) => {
  const match = /Time:\s+(?:(\d+)m)?([\d.]+)(ms|s)/.exec(stdout)
  if (!match) return undefined
  return Number(match[1] ?? 0) * 60_000 + Number(match[2]) * (match[3] === "ms" ? 1 : 1000)
}
const stdoutOf = (step: Step) => {
  const output = typeof step.output === "string" ? step.output : JSON.stringify(step.output ?? "")
  return /"stdout":"((?:[^"\\]|\\.)*)/.exec(output)?.[1]?.replace(/\\n/g, "\n") ?? ""
}

/** The numbers one Cloudflare run reports. Times in milliseconds. */
export function measure(mode: string, size: string, instance: Instance) {
  const steps = instance.steps.filter(step => step.end)
  const find = (name: string) => steps.find(step => step.name === name)
  const total = ms(instance.end!) - ms(instance.start)
  const setupEnd = mode === "single" ? find("install:commit-1") : steps.find(step => step.name.startsWith("file:"))
  const setup = setupEnd ? ms(setupEnd.end!) - ms(instance.start) : NaN
  if (mode === "single") {
    const command = find('command:["turbo run",1]-1')!
    const commit = find("turbo run:commit-1")
    const turbo = JSON.parse(/\{.*/.exec(stdoutOf(command).replace(/\\"/g, '"'))?.[0] ?? "{}")
    return {
      total, setup, containers: 1, tasks: turbo.tasks,
      graph: ms(command.end!) - ms(command.start),
      commit: commit ? ms(commit.end!) - ms(commit.start) : 0,
      taskWork: turbo.taskMs, criticalPathWork: turbo.criticalPathMs, peak: turbo.peakConcurrency,
    }
  }
  const tasks = new Map<string, { exec: Step; commit?: Step }>()
  for (const step of steps) {
    const exec = /^command:\["task:(.+)",1\]-1$/.exec(step.name)
    if (exec) tasks.set(exec[1]!, { ...tasks.get(exec[1]!), exec: step })
    const commit = /^task:(.+):commit-1$/.exec(step.name)
    if (commit) tasks.set(commit[1]!, { ...tasks.get(commit[1]!)!, commit: step })
  }
  const finished = (id: string) => ms((tasks.get(id)!.commit ?? tasks.get(id)!.exec).end!)
  const graphStart = setupEnd ? ms(setupEnd.end!) : ms(instance.start)
  const graphEnd = Math.max(...[...tasks.keys()].map(finished))
  // The slowest chain, walked back from the last task to finish through the
  // prerequisite that finished last. Needs the graph the plan action read.
  const graph = taskGraph(size)
  const chain: Array<string> = []
  let current: string | undefined = [...tasks.keys()].reduce((a, b) => finished(a) >= finished(b) ? a : b)
  while (current) {
    chain.unshift(current)
    const parents: Array<string> = (graph.get(current) ?? []).filter(id => tasks.has(id))
    current = parents.length ? parents.reduce((a, b) => finished(a) >= finished(b) ? a : b) : undefined
  }
  const sum = (values: Iterable<number>) => [...values].reduce((a, b) => a + b, 0)
  const execMs = (id: string) => ms(tasks.get(id)!.exec.end!) - ms(tasks.get(id)!.exec.start)
  const commitMs = (id: string) => tasks.get(id)!.commit ? ms(tasks.get(id)!.commit!.end!) - ms(tasks.get(id)!.commit!.start) : 0
  const turboMs = (id: string) => turboTime(stdoutOf(tasks.get(id)!.exec)) ?? NaN
  const chainTurbo = sum(chain.map(turboMs))
  const chainExec = sum(chain.map(execMs))
  const chainCommit = sum(chain.map(commitMs))
  return {
    total, setup, containers: tasks.size, tasks: tasks.size,
    graph: graphEnd - graphStart,
    taskWork: sum([...tasks.keys()].map(turboMs)),
    containerTime: sum([...tasks.keys()].map(id => execMs(id) + commitMs(id))),
    chain: { tasks: chain.length, turbo: chainTurbo, exec: chainExec, commit: chainCommit,
      waiting: graphEnd - graphStart - chainExec - chainCommit, ids: chain },
  }
}

/** Every task depends on its package's dependencies' builds (`^build`). The
 * generator is deterministic, so regenerating gives the run's exact graph. */
const graphs = new Map<string, Map<string, Array<string>>>()
function taskGraph(size: string) {
  const known = graphs.get(size)
  if (known) return known
  const [packages, modules] = size.split("x")
  const out = fs.mkdtempSync(path.join(fs.realpathSync(process.env.TMPDIR ?? "/tmp"), "turbo-split-graph-"))
  const graph = new Map<string, Array<string>>()
  try {
    execFileSync(process.execPath, [path.join(here, "scripts/generate.mjs"), "--out", out, "--packages", packages!, "--modules", modules!])
    for (const name of fs.readdirSync(path.join(out, "packages"))) {
      const manifest = JSON.parse(fs.readFileSync(path.join(out, "packages", name, "package.json"), "utf8"))
      for (const task of Object.keys(manifest.scripts))
        graph.set(`${manifest.name}#${task}`, Object.keys(manifest.dependencies ?? {}).map(dependency => `${dependency}#build`))
    }
  } finally {
    fs.rmSync(out, { recursive: true, force: true })
  }
  graphs.set(size, graph)
  return graph
}

const api = async (method: string, route: string, body?: unknown) => {
  const login = await cloudflareLogin()
  const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${login.accountId}/workflows/${workflowName}${route}`, {
    method, headers: { authorization: `Bearer ${login.token}`, "content-type": "application/json" },
    ...(body ? { body: JSON.stringify(body) } : {}),
  })
  const json = await response.json() as { success: boolean; result: any; errors: unknown }
  if (!json.success) throw Error(`Cloudflare API ${method} ${route}: ${JSON.stringify(json.errors)}`)
  return json.result
}

const save = (file: string, rows: ReadonlyArray<unknown>) => {
  fs.mkdirSync(resultsDirectory, { recursive: true })
  fs.writeFileSync(path.join(resultsDirectory, file), JSON.stringify(rows, null, 1) + "\n")
}
const load = (file: string): Array<any> => {
  try { return JSON.parse(fs.readFileSync(path.join(resultsDirectory, file), "utf8")) } catch { return [] }
}

async function cloudflare(values: Record<string, string | undefined>) {
  const mode = values.mode!, size = values.size!, runs = Number(values.runs ?? 5), revision = values.revision!
  const [packages, modules] = size.split("x").map(Number)
  const snapshots = values.snapshots ?? "every-action"
  if (snapshots === "when-needed") workflowName = values.worker ?? "turbo-split-bench-live"
  const file = `cloudflare-${snapshots}-${mode}-${size}.json`
  const rows = load(file)
  while (rows.filter(row => row.status === "complete").length < runs) {
    const team = `run-${randomUUID().slice(0, 18)}`
    const created = await api("POST", "/instances", { params: {
      repository, revision, mode, packages, modules,
      ...(mode.startsWith("split-remote-cache") ? { cacheUrl: workerUrl(), team } : {}),
    } })
    let instance: Instance
    for (;;) {
      await new Promise(resolve => setTimeout(resolve, 10_000))
      instance = await api("GET", `/instances/${created.id}`)
      if (["complete", "errored", "terminated"].includes(instance.status)) break
    }
    const row = { id: created.id, size, mode, revision, status: instance.status,
      ...(instance.status === "complete" ? { metrics: measure(mode, size, instance) } : { error: String((instance.error as { message?: unknown } | undefined)?.message ?? instance.error).slice(-260) }) }
    fs.mkdirSync(path.join(resultsDirectory, "raw"), { recursive: true })
    fs.writeFileSync(path.join(resultsDirectory, "raw", `${created.id}.json`), JSON.stringify(instance))
    rows.push(row)
    save(file, rows)
    console.log(JSON.stringify({ ...row, metrics: undefined, ...("metrics" in row ? { total: row.metrics.total, graph: row.metrics.graph } : {}) }))
    if (instance.status !== "complete" && rows.filter(row => row.status !== "complete").length >= Number(values.failures ?? 2)) break
  }
}

function github(values: Record<string, string | undefined>) {
  const log = execFileSync("gh", ["run", "view", values.run!, "--log"], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 })
  const rows = log.split("\n").flatMap(line => {
    const match = /BENCH_RESULT (\{.*\})\s*$/.exec(line)
    return match && !line.includes("echo") ? [JSON.parse(match[1]!)] : []
  })
  // Whole job: runner start to finish (checkout, Node, generate, install, turbo run).
  const jobs = execFileSync("gh", ["api", "--paginate", `repos/ericclemmons/effect-ci/actions/runs/${values.run}/jobs`,
    "--jq", ".jobs[] | [.name, .started_at, .completed_at] | @json"], { encoding: "utf8" })
    .trim().split("\n").map(line => JSON.parse(line) as [string, string, string])
  save("github.json", rows.map(row => {
    const job = jobs.find(([name]) => name === `turbo run ${row.size} (#${row.run})`)
    return { ...row, githubRun: values.run, ...(job ? { jobMs: ms(job[2]) - ms(job[1]) } : {}) }
  }))
  console.log(`${rows.length} GitHub results`)
}

function report() {
  const seconds = (value: number) => Number.isFinite(value) ? `${(value / 1000).toFixed(1)}s` : "–"
  const sizes = ["10x12", "20x12", "30x12", "40x12", "40x48", "80x24"]
  const variants = [
    ["when-needed", "single", "Cloudflare, one Container, one `turbo run`"],
    ["when-needed", "split-remote-cache-check", "Cloudflare split, remote cache, no task snapshots"],
    ["when-needed", "split-remote-cache", "Cloudflare split, remote cache, snapshot after each task"],
    ["every-action", "single", "Cloudflare, one `turbo run`, `reuseWorkspace: false`"],
    ["every-action", "split-remote-cache", "Cloudflare split, remote cache, `reuseWorkspace: false`"],
    ["every-action", "split", "Cloudflare shipped `turbo.tags(\"ci\")`"],
  ] as const
  const githubRows = load("github.json")
  const med = (rows: ReadonlyArray<any>, value: (row: any) => number) => seconds(median(rows.map(value)))
  const summary: Array<Record<string, unknown>> = []
  const lines = ["| size | how | runs | whole run | task graph | slowest chain: Turbo work / exec / snapshots | summed task work | Containers | Container time |",
    "|---|---|---|---|---|---|---|---|---|"]
  for (const size of sizes) {
    const gh = githubRows.filter(row => row.size === size)
    if (gh.length) lines.push(`| ${size} | GitHub ubuntu-latest, one \`turbo run\` | ${gh.length} | ${med(gh, row => row.jobMs ?? NaN)} | ${med(gh, row => row.turbo.wallMs)} | ` +
      `${med(gh, row => row.turbo.criticalPathMs)} / – / – | ${med(gh, row => row.turbo.taskMs)} | – | – |`)
    for (const [snapshots, mode, label] of variants) {
      const rows = load(`cloudflare-${snapshots}-${mode}-${size}.json`)
      if (!rows.length) continue
      const ok = rows.filter(row => row.status === "complete").map(row => row.metrics)
      if (!ok.length) { lines.push(`| ${size} | ${label} | ${rows.length} | failed: ${String(rows[0].error).split("\n")[0]} | | | | | |`); continue }
      const single = mode === "single"
      summary.push({ size, snapshots, mode, runs: ok.length, total: median(ok.map(m => m.total)), graph: median(ok.map(m => m.graph)) })
      lines.push(`| ${size} | ${label} | ${ok.length} | ${med(ok, m => m.total)} | ${med(ok, m => m.graph)} | ` +
        (single ? `${med(ok, m => m.criticalPathWork ?? NaN)} / – / –` :
          `${med(ok, m => m.chain.turbo)} / ${med(ok, m => m.chain.exec)} / ${med(ok, m => m.chain.commit)}`) +
        ` | ${med(ok, m => m.taskWork ?? NaN)} | ${median(ok.map(m => m.containers))} | ${single ? med(ok, m => m.graph) : med(ok, m => m.containerTime)} |`)
    }
  }
  fs.writeFileSync(path.join(resultsDirectory, "summary.json"), JSON.stringify(summary, null, 1) + "\n")
  console.log(lines.join("\n"))
}

const [command, ...rest] = process.argv.slice(2)
const { values } = parseArgs({ args: rest, allowPositionals: true, options: {
  mode: { type: "string" }, size: { type: "string" }, runs: { type: "string" }, revision: { type: "string" },
  run: { type: "string" }, failures: { type: "string" }, snapshots: { type: "string" }, worker: { type: "string" },
} })
if (command === "cloudflare") await cloudflare(values)
else if (command === "github") github(values)
else if (command === "report") report()
else if (command === "measure") console.log(JSON.stringify(measure(values.mode!, values.size!, JSON.parse(fs.readFileSync(rest.at(-1)!, "utf8")).result ?? JSON.parse(fs.readFileSync(rest.at(-1)!, "utf8"))), null, 1))
else throw Error("usage: bench.ts cloudflare|github|report")
