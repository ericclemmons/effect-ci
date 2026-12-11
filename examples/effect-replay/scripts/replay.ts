#!/usr/bin/env node
// Replays Effect-TS/effect commits on effect-ci: one Workflow run per commit on the
// bench Worker (alchemy.run.ts), every check.yml job in its own Container.
//
//   node scripts/replay.ts <upstream-sha>... [--jobs "Static,Types (Check)"]
//   node scripts/replay.ts wait <upstream-sha> <instance-id>  # resume waiting for a started run
//   node scripts/replay.ts measure <instance-id>          # re-measure a finished run
//   node scripts/replay.ts logs <instance-id> [job]       # each job's stored output
//   node scripts/replay.ts compare data/replay/<sha>.json # job-by-job table against GitHub
//   node scripts/replay.ts lockfiles                      # distinct lockfiles (images) among the pilot's commits
//   node scripts/replay.ts pilot --speed 10 [--dry-run]   # the pilot's pushes and merges at their real relative times
//
// For each SHA: fetch the commit from GitHub (depth 1), add .cloudflare/ci/ as a
// child commit, push it to the Artifacts repo, make sure the toolchain image is
// built (once per Dockerfile and lockfile), start the Workflow, wait, write data/replay/<sha>.json.
// Uses the `cf` login (or CLOUDFLARE_API_TOKEN); refuses any account but the personal one.
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { parseArgs } from "node:util"
import { imageName } from "@effect-ci/ci/internal"
import { cloudflareLogin } from "../../../apps/effect-ci/cloudflare-login.ts"
import { prepareImage, pushedImage, registry, type RegistryCredential } from "../../../apps/effect-ci/src/host-images.ts"

const here = path.dirname(path.dirname(new URL(import.meta.url).pathname))
const upstream = "https://github.com/Effect-TS/effect"
const workflowName = "effect-replay-bench"
const namespace = "effect-replay"
const repoName = "effect"
/** The personal account (`*.ericclemmons.workers.dev`), never the work one. */
const personalSubdomain = "ericclemmons"
const overlay = [".cloudflare/ci/Dockerfile", ".cloudflare/ci/run.sh"]
const cacheGit = path.join(here, ".cache", "effect.git")
const dataDirectory = path.join(here, "data", "replay")

const { values, positionals } = parseArgs({ allowPositionals: true, options: {
  jobs: { type: "string" }, speed: { type: "string" }, "dry-run": { type: "boolean" },
} })
/** Commands that read only local data and GitHub skip the Cloudflare login. */
const offline = ["compare", "lockfiles"].includes(positionals[0] ?? "") || (positionals[0] === "pilot" && values["dry-run"] === true)
let login = offline ? { accountId: "", token: "" } : await cloudflareLogin()
/** The Cloudflare API, with a fresh `cf` login (OAuth tokens expire within the hour) and retries. */
const cf = async <T = any>(method: string, route: string, body?: unknown, attempt = 1): Promise<T> => {
  let json: { success: boolean; result: T; errors: unknown }
  try {
    const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${login.accountId}${route}`, {
      method, headers: { authorization: `Bearer ${login.token}`, "content-type": "application/json" },
      ...(body ? { body: JSON.stringify(body) } : {}),
    })
    json = await response.json() as typeof json
  } catch (error) {
    if (attempt >= 5) throw error
    await new Promise(resolve => setTimeout(resolve, 5000))
    return cf(method, route, body, attempt + 1)
  }
  if (!json.success && attempt < 3 && /authentic|10000|10105/.test(JSON.stringify(json.errors)) && method === "GET") {
    login = await cloudflareLogin()
    return cf(method, route, body, attempt + 1)
  }
  if (!json.success) throw Error(`Cloudflare API ${method} ${route}: ${JSON.stringify(json.errors)}`)
  return json.result
}
const subdomain = offline ? personalSubdomain : (await cf<{ subdomain: string }>("GET", "/workers/subdomain")).subdomain
if (subdomain !== personalSubdomain) throw Error(`Refusing account ${login.accountId} (*.${subdomain}.workers.dev): replays run on *.${personalSubdomain}`)

const git = (args: ReadonlyArray<string>, options: { input?: string; env?: Record<string, string> } = {}) =>
  execFileSync("git", ["--git-dir", cacheGit, ...args], { encoding: "utf8", maxBuffer: 1 << 26,
    ...(options.input !== undefined ? { input: options.input } : {}), env: { ...process.env, ...options.env } }).trim()

/** The upstream commit plus .cloudflare/ci/, as a child commit. Deterministic: same inputs, same SHA. */
function overlayCommit(sha: string) {
  if (!fs.existsSync(cacheGit)) execFileSync("git", ["init", "--quiet", "--bare", cacheGit])
  try { git(["cat-file", "-e", `${sha}^{commit}`]) } catch { git(["fetch", "--quiet", "--depth=1", upstream, sha]) }
  const index = path.join(cacheGit, `index-${process.pid}`)
  const env = { GIT_INDEX_FILE: index }
  try {
    git(["read-tree", sha], { env })
    for (const file of overlay) {
      const blob = git(["hash-object", "-w", path.join(here, file)])
      git(["update-index", "--add", "--cacheinfo", `${fs.statSync(path.join(here, file)).mode & 0o111 ? "100755" : "100644"},${blob},${file}`], { env })
    }
    const tree = git(["write-tree"], { env })
    const date = git(["show", "-s", "--format=%cI", sha])
    const identity = { GIT_AUTHOR_NAME: "effect-replay", GIT_AUTHOR_EMAIL: "effect-replay@effect-ci.invalid", GIT_AUTHOR_DATE: date,
      GIT_COMMITTER_NAME: "effect-replay", GIT_COMMITTER_EMAIL: "effect-replay@effect-ci.invalid", GIT_COMMITTER_DATE: date }
    return git(["commit-tree", tree, "-p", sha, "-m", `effect-ci replay of Effect-TS/effect@${sha}`], { env: identity })
  } finally { fs.rmSync(index, { force: true }) }
}

async function push(child: string, sha: string) {
  const repo = await cf<{ remote: string }>("GET", `/artifacts/namespaces/${namespace}/repos/${repoName}`)
  const token = await cf<{ plaintext: string }>("POST", `/artifacts/namespaces/${namespace}/tokens`, { repo: repoName, scope: "write", ttl: 600 })
  execFileSync("git", ["--git-dir", cacheGit, "-c", `http.extraHeader=Authorization: Bearer ${token.plaintext}`,
    "push", "--quiet", "--force", repo.remote, `${child}:refs/heads/replay/${sha}`], { stdio: ["ignore", "inherit", "inherit"] })
}

// ── Workflow runs ────────────────────────────────────────────────────────────
interface Step { readonly name: string; readonly start: string; readonly end: string | null; readonly success?: boolean; readonly output?: unknown; readonly error?: unknown }
interface Instance { readonly status: string; readonly start: string; readonly end: string | null; readonly steps: ReadonlyArray<Step>; readonly error?: unknown; readonly params?: unknown }

async function runInstance(params: Record<string, unknown>) {
  const created = await cf<{ id: string }>("POST", `/workflows/${workflowName}/instances`, { params })
  console.log(`  instance ${created.id}`)
  return waitFor(created.id)
}

async function waitFor(id: string) {
  const created = { id }
  let instance: Instance
  let seen = 0
  for (;;) {
    await new Promise(resolve => setTimeout(resolve, 15_000))
    instance = await cf<Instance>("GET", `/workflows/${workflowName}/instances/${created.id}`)
    const done = instance.steps.filter(step => step.end).length
    if (done !== seen) { seen = done; console.log(`  ${instance.status}: ${done}/${instance.steps.length} steps`) }
    if (["complete", "errored", "terminated"].includes(instance.status)) break
  }
  fs.mkdirSync(path.join(dataDirectory, "raw"), { recursive: true })
  fs.writeFileSync(path.join(dataDirectory, "raw", `${created.id}.json`), JSON.stringify(instance))
  return { id: created.id, instance }
}

/** `<instance>/<job>` → the Durable Object (Container) it ran in. */
const containersOf = new Map<string, string>()
/** Each job's full stdout (result line, failure tail), which the Worker keeps in KV. */
async function jobLogs(instance: string): Promise<Record<string, string>> {
  const namespaces = await cf<Array<{ id: string; title: string }>>("GET", "/storage/kv/namespaces?per_page=100")
  const kv = namespaces.find(namespace => namespace.title === "effect-replay-bench-logs")
  if (!kv) return {}
  const keys = await cf<Array<{ name: string; metadata?: { container?: string } }>>("GET", `/storage/kv/namespaces/${kv.id}/keys?prefix=${encodeURIComponent(`${instance}/`)}`)
  const logs: Record<string, string> = {}
  for (const { name, metadata } of keys) {
    if (metadata?.container) containersOf.set(`${instance}/${name.slice(instance.length + 1)}`, metadata.container)
    const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${login.accountId}/storage/kv/namespaces/${kv.id}/values/${encodeURIComponent(name)}`,
      { headers: { authorization: `Bearer ${login.token}` } })
    if (response.ok) logs[name.slice(instance.length + 1)] = await response.text()
  }
  return logs
}

// ── Toolchain image ──────────────────────────────────────────────────────────
const imagesFile = path.join(dataDirectory, "images.json")
const registryCredential = (target: ReturnType<typeof registry>, permissions: ReadonlyArray<"push" | "pull">) =>
  cf<RegistryCredential>("POST", `/containers/registries/${target.host}/credentials`, { expiration_minutes: 60, permissions })

/** The context files a Dockerfile COPYs (or ADDs), not those from another stage or image. */
export const copiedFiles = (dockerfile: string): ReadonlyArray<string> =>
  dockerfile.replace(/\\\n/g, " ").split("\n").flatMap(line => {
    const words = line.trim().split(/\s+/)
    if (!/^(COPY|ADD)$/i.test(words[0] ?? "") || words.some(word => /^--from=/.test(word))) return []
    const sources = words.slice(1).filter(word => !word.startsWith("--"))
    return sources.slice(0, -1)
  })

/** The image name for a commit: CI.image's hash of the Dockerfile, extended with every file it
 * COPYs from the context (the lockfile, its workspace settings and patches), as in the commit. A new lockfile, a new image. */
export function imageFor(commit: string) {
  // A file or directory, by its blob ids (content-addressed): `git ls-tree -r` of the path.
  const read = (file: string) => execFileSync("git", ["--git-dir", cacheGit, "ls-tree", "-r", "--full-tree", commit, "--", file.replace(/\/$/, "")], { maxBuffer: 1 << 26 })
  const dockerfile = execFileSync("git", ["--git-dir", cacheGit, "show", `${commit}:.cloudflare/ci/Dockerfile`], { maxBuffer: 1 << 26 })
  const files = [...copiedFiles(new TextDecoder().decode(dockerfile))].sort()
  return imageName(Buffer.concat([dockerfile, ...files.flatMap((file: string) => [Buffer.from(`\0${file}\0`), read(file)])]))
}

/** The digest-pinned image for this Dockerfile and lockfile, built in a run once. */
async function toolchainImage(child: string): Promise<string> {
  const image = imageFor(child)
  const known: Record<string, string> = fs.existsSync(imagesFile) ? JSON.parse(fs.readFileSync(imagesFile, "utf8")) : {}
  if (known[image]) return known[image]
  const target = registry(login.accountId, workflowName)
  let ref: string | undefined
  try { ref = await pushedImage(target, image, await registryCredential(target, ["pull"])) } catch { /* not pushed yet */ }
  if (!ref) {
    console.log(`  building ${image} in a run`)
    const credential = await registryCredential(target, ["push", "pull"])
    const { id, instance } = await runInstance({ mode: "image", revision: child, image,
      registry: { repository: `${target.host}/${target.repository}`, ...credential } })
    if (instance.status !== "complete") throw Error(`Image build ${id} ${instance.status}: ${JSON.stringify(instance.error).slice(0, 2000)}`)
    ref = await pushedImage(target, image, await registryCredential(target, ["pull"]))
    recordBuild(image, id, instance)
  }
  console.log(`  preparing ${ref}`)
  const preparing = Date.now()
  await prepareImage(target, ref, login.token)
  console.log(`  prepared in ${((Date.now() - preparing) / 1000).toFixed(0)}s`)
  fs.mkdirSync(dataDirectory, { recursive: true })
  fs.writeFileSync(imagesFile, JSON.stringify({ ...known, [image]: ref }, null, 1) + "\n")
  return ref
}

/** data/replay/builds.json: each image build's steps (checkout, build, push), in seconds. */
function recordBuild(image: string, id: string, instance: Instance) {
  const file = path.join(dataDirectory, "builds.json")
  const builds = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : {}
  const stepsOf = Object.fromEntries(instance.steps.filter(step => step.end).map(step => [step.name, (ms(step.end!) - ms(step.start)) / 1000]))
  const build = /REPLAY_BUILD seconds=(\d+) bytes=(\d+)/.exec(JSON.stringify(instance.steps.map(step => step.output)))
  builds[image] = { instance: id, totalSeconds: instance.end ? (ms(instance.end) - ms(instance.start)) / 1000 : null, steps: stepsOf,
    ...(build ? { dockerBuildSeconds: Number(build[1]), imageBytes: Number(build[2]) } : {}) }
  fs.writeFileSync(file, JSON.stringify(builds, null, 1) + "\n")
  console.log(`  built in ${builds[image].totalSeconds}s: ${JSON.stringify(stepsOf)}`)
}

// ── Measurement ──────────────────────────────────────────────────────────────
const ms = (value: string) => Date.parse(value)
interface Result {
  readonly exitCode: number; readonly boot: number; readonly started?: number | null; readonly dockerd: number | null; readonly imagesLoaded: number | null; readonly start: number; readonly end: number; readonly steps: ReadonlyArray<[string, number]>; readonly logBytes: number
  readonly machine?: { readonly cpus: number; readonly memoryBytes: number; readonly cgroupMemoryMax: string; readonly nodeHeapLimitBytes: number }
}
/** An action step's stdout: its `step.output` events. */
const stdoutOf = (step: Step): string => {
  let output = step.output as { events?: ReadonlyArray<{ type: string; stream?: string; text?: string }> } | string | undefined
  // The API returns the step's value as a JSON string (truncated when large).
  if (typeof output === "string") try { output = JSON.parse(output) } catch { /* plain or truncated */ }
  if (output && typeof output === "object" && Array.isArray(output.events))
    return output.events.filter(event => event.type === "step.output" && event.stream === "stdout").map(event => event.text ?? "").join("")
  return typeof output === "string" ? output : JSON.stringify(output ?? "")
}
const resultOf = (step: Step | undefined, log?: string): Result | undefined => {
  if (!step) return undefined
  // A truncated output stays a JSON-escaped string: unescape it.
  const stdout = log ?? stdoutOf(step)
  const line = /REPLAY_RESULT (\{[^\n]*?\})(?:\\n|\n|$)/.exec(stdout.includes('\\"') ? stdout.replace(/\\"/g, '"') : stdout)?.[1]
  return line ? JSON.parse(line) : undefined
}
/** Each job runs in its own Container with its steps prefixed `<job>/` (src/worker.ts). */
const jobStep = (steps: ReadonlyArray<Step>, job: string, name: string) => steps.find(step => step.name === `${job}/${name}-1`)
const stepMsOf = (result: Result, label: string) => {
  const index = result.steps.findIndex(([name]) => name === label)
  return index < 0 ? null : (result.steps[index + 1]?.[1] ?? result.end) - result.steps[index]![1]
}

/** Times in milliseconds. Check fields are keyed by GitHub job name. Container-clock times
 * (boot, dockerd, images loaded, steps) are compared with Workflow-clock step times. */
export function measure(instance: Instance, id: string, logs: Record<string, string> = {}) {
  const start = ms(instance.start)
  const steps = instance.steps
  const jobNames = [...new Set(steps.flatMap(step => /^(.+)\/workspace-lineage:plan-1$/.exec(step.name)?.[1] ?? []))]
  const checks: Record<string, unknown> = {}
  let containerMs = 0
  for (const name of jobNames) {
    const checkout = jobStep(steps, name, "checkout")
    const action = jobStep(steps, name, `action:${JSON.stringify(name)}`)
    const result = resultOf(action, logs[name])
    const at = (value: string | null | undefined) => value ? ms(value) : NaN
    const numbered = result ? result.steps.filter(([label]) => /^\d+$/.test(label)) : []
    const docker = result?.dockerd !== null && result?.dockerd !== undefined
    const jobMs = at(action?.end) - at(checkout?.start)
    checks[name] = {
      pass: result ? result.exitCode === 0 : false,
      exitCode: result?.exitCode ?? null,
      // Run start → this job's checkout step started (planning, Workflow scheduling).
      queueMs: at(checkout?.start) - start,
      // Checkout step started → the Container's start command ran (image pull on a cold host included).
      containerStartMs: result?.started ? result.started - at(checkout?.start) : null,
      // Checkout step started → its init (PID 1) started, as a cross-check.
      initStartMs: result ? result.boot - at(checkout?.start) : null,
      // Start command → checkout step ended: git clone --depth 1 through the proxy.
      checkoutMs: result?.started ? at(checkout?.end) - result.started : null,
      // Checkout ended → the job's script started (commit, the check's step, the exec RPC).
      handoffMs: result ? result.start - at(checkout?.end) : null,
      chownMs: result ? stepMsOf(result, "s:chown") : null,
      installMs: result ? stepMsOf(result, "s:install") : null,
      // Test jobs: dockerd answering after boot, the test images' `docker load`, and how long
      // the pre-pull step (step 0) still waited for it.
      ...(docker ? {
        dockerdReadyMs: result!.dockerd! - (result!.started ?? result!.boot),
        imagesLoadMs: result!.imagesLoaded !== null ? result!.imagesLoaded! - result!.dockerd! : null,
        imagesReadyAfterStartMs: result!.imagesLoaded !== null ? result!.imagesLoaded! - (result!.started ?? result!.boot) : null,
        prePullWaitMs: stepMsOf(result!, "0"),
      } : {}),
      // The job's own steps after install.
      execMs: result && numbered[0] ? (result.steps.at(-1)![1] - numbered[0][1]) : null,
      steps: result ? numbered.map(([label, time], i) => ({ index: Number(label), ms: (numbered[i + 1]?.[1] ?? result.steps.find(([l, t]) => !/^\d+$/.test(l) && t >= time)?.[1] ?? result.end) - time })) : [],
      // Checkout step start → the check's step ended: the Container's whole job.
      jobMs,
      endMs: at(action?.end) - start,
      ...(result && result.exitCode !== 0 ? { failureTail: (logs[name] ?? stdoutOf(action!).replace(/\\n/g, "\n")).replace(/^.*REPLAY_RESULT .*\n/m, "").replace(/\x1b\[[0-9;]*m/g, "").slice(-12000) } : {}),
      ...(!result ? { error: String((action as { error?: { message?: string } } | undefined)?.error?.message ?? (checkout as { error?: { message?: string } } | undefined)?.error?.message ?? (action ? stdoutOf(action) : "no step")).slice(0, 2000) } : {}),
      ...(containersOf.get(`${id}/${name}`) ? { container: containersOf.get(`${id}/${name}`) } : {}),
      ...(result?.machine ? { machine: result.machine } : {}),
    }
    if (Number.isFinite(jobMs)) containerMs += jobMs
  }
  return {
    instance: id,
    status: instance.status,
    totalMs: instance.end ? ms(instance.end) - start : null,
    // One Container per job, each started from the image: no snapshot, no restore.
    containers: jobNames.length,
    // Sum of Container-busy time: each job's checkout step start to its check's end.
    containerMs,
    checks,
  }
}

// ── Compare with GitHub ──────────────────────────────────────────────────────
const s = (value: number | null | undefined) => value === null || value === undefined || !Number.isFinite(value) ? "–" : `${(value / 1000).toFixed(0)}s`
const gh = (route: string) => JSON.parse(execFileSync("gh", ["api", route], { encoding: "utf8", maxBuffer: 1 << 26 }))

/** GitHub's Check run (push) for the same SHA, job by job, next to ours. Markdown on stdout. */
function compare(file: string) {
  const ours = JSON.parse(fs.readFileSync(file, "utf8"))
  const run = gh(`repos/Effect-TS/effect/actions/workflows/check.yml/runs?head_sha=${ours.upstream}&per_page=20`).workflow_runs
    .find((run: { event: string; conclusion: string }) => run.event === "push") ?? gh(`repos/Effect-TS/effect/actions/workflows/check.yml/runs?head_sha=${ours.upstream}`).workflow_runs[0]
  const jobs = gh(`repos/Effect-TS/effect/actions/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=100`).jobs as Array<any>
  const lines = [`GitHub run ${run.id} (${run.event}, ${run.conclusion}); effect-ci ${ours.instance} (${ours.status})`, "",
    "| job | GitHub job | GitHub after setup | GitHub result | effect-ci job | effect-ci setup (start + checkout + install) | effect-ci exec | effect-ci result |",
    "|---|---|---|---|---|---|---|---|"]
  for (const [name, check] of Object.entries(ours.checks) as Array<[string, any]>) {
    const job = jobs.find(job => job.name === name)
    const setup = job?.steps?.find((step: { name: string }) => step.name === "Install dependencies")
    const githubMs = job?.completed_at && job.conclusion !== "skipped" ? ms(job.completed_at) - ms(job.started_at) : null
    const afterSetup = githubMs && setup?.completed_at ? ms(job.completed_at) - ms(setup.completed_at) : null
    const ourSetup = check.jobMs - (check.execMs ?? NaN)
    lines.push(`| ${name} | ${s(githubMs)} | ${s(afterSetup)} | ${job?.conclusion ?? "–"} | ${s(check.jobMs)} | ${s(ourSetup)} | ${s(check.execMs)} | ${check.pass ? "success" : `failure (${check.exitCode ?? "error"})`} |`)
  }
  const ran = jobs.filter(job => job.conclusion !== "skipped" && job.started_at && job.completed_at)
  const githubWall = ms(run.updated_at) - ms(run.run_started_at)
  lines.push("", `Wall: GitHub ${s(githubWall)} (run start → last job ${s(Math.max(...ran.map(job => ms(job.completed_at))) - ms(run.run_started_at))}), effect-ci ${s(ours.totalMs)}`)
  console.log(lines.join("\n"))
}

// ── Pilot ────────────────────────────────────────────────────────────────────
interface PilotPr { readonly number: number; readonly branch: string; readonly shas: ReadonlyArray<string>; readonly mergeCommit: string; readonly mergedAt: string }
interface GitHubRun { readonly event: string; readonly sha: string; readonly branch: string; readonly created: string; readonly updated: string; readonly started?: string; readonly conclusion: string | null }
interface PilotEvent { readonly at: string; readonly kind: "push" | "merge"; readonly pr: number; readonly sha: string; readonly githubMs: number | null; readonly githubConclusion: string | null }

/** Every pilot push (its first pull_request run's creation) and merge (main's push run, or the merge). */
function pilotEvents(): ReadonlyArray<PilotEvent> {
  const pilot = JSON.parse(fs.readFileSync(path.join(here, "data", "pilot.json"), "utf8")).pilot as ReadonlyArray<PilotPr>
  const runs = fs.readFileSync(path.join(here, "data", "github-check-runs.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line) as GitHubRun)
  const first = (event: string, sha: string) => runs.filter(run => run.event === event && run.sha === sha).sort((a, b) => a.created.localeCompare(b.created))[0]
  const events: Array<PilotEvent> = []
  for (const pr of pilot) {
    for (const sha of pr.shas) {
      const run = first("pull_request", sha)
      if (run) events.push({ at: run.created, kind: "push", pr: pr.number, sha, githubMs: ms(run.updated) - ms(run.started ?? run.created), githubConclusion: run.conclusion })
    }
    const main = first("push", pr.mergeCommit)
    events.push({ at: main?.created ?? pr.mergedAt, kind: "merge", pr: pr.number, sha: pr.mergeCommit,
      githubMs: main ? ms(main.updated) - ms(main.started ?? main.created) : null, githubConclusion: main?.conclusion ?? null })
  }
  return events.sort((a, b) => a.at.localeCompare(b.at))
}

/** Peak number of runs in flight when each lasts `durationMs` from its scaled start. */
const peakOverlap = (starts: ReadonlyArray<number>, durationMs: number) => {
  const edges = starts.flatMap(start => [[start, 1], [start + durationMs, -1]] as const).sort((a, b) => a[0] - b[0] || a[1] - b[1])
  let current = 0, peak = 0
  for (const [, delta] of edges) peak = Math.max(peak, current += delta)
  return peak
}

/** Replays the pilot's pushes and merges at their real relative times divided by `speed`:
 * each starts on schedule whether or not earlier runs finished, as on GitHub. */
async function pilot(speed: number, dryRun: boolean) {
  const events = pilotEvents()
  const t0 = ms(events[0]!.at)
  const schedule = events.map(event => ({ ...event, offsetMs: (ms(event.at) - t0) / speed }))
  const spanMs = ms(events.at(-1)!.at) - t0
  const github = events.flatMap(event => event.githubMs ?? [])
  const median = [...github].sort((a, b) => a - b)[Math.floor(github.length / 2)] ?? 0
  const replayed = JSON.parse(fs.readFileSync(path.join(dataDirectory, "0029d511f3135e7c5f35d574de0b8efd325fcb48.json"), "utf8")) as { totalMs: number }
  const gaps = schedule.slice(1).map((event, i) => event.offsetMs - schedule[i]!.offsetMs)
  const byHour = new Map<number, number>()
  for (const event of schedule) byHour.set(Math.floor(event.offsetMs / 3_600_000), (byHour.get(Math.floor(event.offsetMs / 3_600_000)) ?? 0) + 1)
  const fmt = (value: number) => value >= 3_600_000 ? `${(value / 3_600_000).toFixed(1)}h` : value >= 60_000 ? `${(value / 60_000).toFixed(1)}m` : `${(value / 1000).toFixed(0)}s`
  console.log([
    `pilot: ${schedule.length} runs (${schedule.filter(e => e.kind === "push").length} pushes, ${schedule.filter(e => e.kind === "merge").length} merges) from ${new Set(schedule.map(e => e.pr)).size} PRs`,
    `real span ${fmt(spanMs)} (${events[0]!.at} → ${events.at(-1)!.at}); at --speed ${speed}: ${fmt(spanMs / speed)}`,
    `gaps between starts at speed ${speed}: median ${fmt([...gaps].sort((a, b) => a - b)[Math.floor(gaps.length / 2)] ?? 0)}, min ${fmt(Math.min(...gaps))}`,
    `busiest scaled hour: ${Math.max(...byHour.values())} runs; scaled hours with runs: ${byHour.size}`,
    `runs in flight (run durations don't scale): peak ${peakOverlap(schedule.map(e => e.offsetMs), replayed.totalMs)} at our ${fmt(replayed.totalMs)} per run, ` +
      `${peakOverlap(schedule.map(e => e.offsetMs), median)} at GitHub's median ${fmt(median)}; on GitHub, unscaled: ${peakOverlap(events.map(e => ms(e.at) - t0), median)}`,
    `Containers at that peak: ${peakOverlap(schedule.map(e => e.offsetMs), replayed.totalMs) * 20} (20 jobs a run); the bench Workflow's concurrency limit is 2 (alchemy.run.ts)`,
    `GitHub cancelled ${events.filter(e => e.githubConclusion === "cancelled").length} of these runs (superseded pushes); this mode starts all of them (supersede-on-Cloudflare isn't here yet)`,
  ].join("\n"))
  console.log("\nfirst 15:")
  for (const event of schedule.slice(0, 15)) console.log(`  +${fmt(event.offsetMs).padStart(6)}  ${event.kind.padEnd(5)}  #${event.pr}  ${event.sha.slice(0, 8)}  GitHub ${event.githubConclusion ?? "–"} ${event.githubMs ? fmt(event.githubMs) : "–"}`)
  const file = path.join(here, "data", "pilot-schedule.json")
  fs.writeFileSync(file, JSON.stringify({ speed, spanMs, events: schedule }, null, 1) + "\n")
  console.log(`\n→ ${path.relative(process.cwd(), file)}`)
  if (dryRun) return
  // Not yet executed: waits on supersede-on-Cloudflare. Each run starts on schedule, then all are awaited.
  const started = performance.now()
  await Promise.all(schedule.map(async event => {
    await new Promise(resolve => setTimeout(resolve, Math.max(0, event.offsetMs - (performance.now() - started))))
    const child = overlayCommit(event.sha)
    await push(child, event.sha)
    const imageRef = await toolchainImage(child)
    const created = await cf<{ id: string }>("POST", `/workflows/${workflowName}/instances`, { params: { mode: "replay", revision: child, imageRef } })
    console.log(`+${fmt(performance.now() - started)} ${event.kind} #${event.pr} ${event.sha.slice(0, 8)} → ${created.id}`)
    const { instance } = await waitFor(created.id)
    await record(event.sha, created.id, instance)
  }))
}

// ── Lockfiles ────────────────────────────────────────────────────────────────
/** Distinct lockfiles (and lockfile + pnpm-workspace.yaml, what the image hashes) among the
 * pilot's commits: each commit's root tree through `gh api`, blob ids only. */
function lockfiles() {
  const file = path.join(here, "data", "pilot-lockfiles.json")
  const known: Record<string, { lock: string; workspace: string }> = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")).commits : {}
  const pilot = JSON.parse(fs.readFileSync(path.join(here, "data", "pilot.json"), "utf8")).pilot as ReadonlyArray<PilotPr>
  const shas = [...new Set(pilot.flatMap(pr => [...pr.shas, pr.mergeCommit]))]
  for (const sha of shas) {
    if (known[sha]) continue
    const tree = gh(`repos/Effect-TS/effect/git/trees/${sha}`).tree as Array<{ path: string; sha: string }>
    known[sha] = { lock: tree.find(entry => entry.path === "pnpm-lock.yaml")!.sha, workspace: tree.find(entry => entry.path === "pnpm-workspace.yaml")!.sha }
  }
  const locks = new Set(shas.map(sha => known[sha]!.lock))
  const images = new Set(shas.map(sha => `${known[sha]!.lock}:${known[sha]!.workspace}`))
  const mergeLocks = new Set(pilot.map(pr => known[pr.mergeCommit]!.lock))
  const summary = { commits: shas.length, lockfiles: locks.size, images: images.size, mainLockfiles: mergeLocks.size,
    prsChangingLockfile: pilot.filter(pr => new Set(pr.shas.map(sha => known[sha]!.lock)).size > 1 || pr.shas.some(sha => known[sha]!.lock !== known[pr.mergeCommit]!.lock)).length }
  fs.writeFileSync(file, JSON.stringify({ ...summary, commits: known }, null, 1) + "\n")
  console.log(JSON.stringify(summary, null, 1))
}

// ── Main ─────────────────────────────────────────────────────────────────────
/** data/replay/<sha>.json and runs/<sha>-<instance>.json, or partial/<sha>-<instance>.json for a subset of jobs. */
async function record(sha: string, id: string, instance: Instance) {
  const params = (instance.params ?? {}) as { revision?: string; imageRef?: string; jobs?: ReadonlyArray<string> }
  const result = { upstream: sha, revision: params.revision, worker: `https://${workflowName}.${subdomain}.workers.dev`,
    imageRef: params.imageRef, ...(params.jobs ? { jobs: params.jobs } : {}), setup: "image", ...measure(instance, id, await jobLogs(id)) }
  // Every run under runs/ (partial/ for a subset of jobs); <sha>.json is the latest full run.
  const file = params.jobs ? path.join(dataDirectory, "partial", `${sha}-${id}.json`) : path.join(dataDirectory, `${sha}.json`)
  for (const target of params.jobs ? [file] : [file, path.join(dataDirectory, "runs", `${sha}-${id}.json`)]) {
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, JSON.stringify(result, null, 1) + "\n")
  }
  console.log(`  ${instance.status} in ${((result.totalMs ?? NaN) / 1000).toFixed(1)}s → ${path.relative(process.cwd(), file)}`)
}

if (positionals[0] === "wait") {
  // Resume: wait for a started run and record it. replay.ts wait <upstream-sha> <instance-id>
  const [, sha, id] = positionals as [string, string, string]
  await record(sha, id, (await waitFor(id)).instance)
} else if (positionals[0] === "compare") {
  compare(positionals[1]!)
} else if (positionals[0] === "lockfiles") {
  lockfiles()
} else if (positionals[0] === "pilot") {
  await pilot(Number(values.speed ?? 10), values["dry-run"] === true)
} else if (positionals[0] === "logs") {
  // replay.ts logs <instance-id> [job]: each job's stored stdout (result line, failure tail or diagnostic log).
  const logs = await jobLogs(positionals[1]!)
  for (const [name, log] of Object.entries(logs)) if (!positionals[2] || name === positionals[2]) console.log(`── ${name}\n${log}`)
} else if (positionals[0] === "measure") {
  const id = positionals[1]!
  const instance = await cf<Instance>("GET", `/workflows/${workflowName}/instances/${id}`)
  console.log(JSON.stringify(measure(instance, id, await jobLogs(id)), null, 1))
} else {
  if (!positionals.length || !positionals.every(sha => /^[a-f0-9]{40}$/.test(sha))) throw Error("usage: replay.ts <upstream-sha>... [--jobs a,b]")
  const jobs = values.jobs?.split(",").map(job => job.trim()).filter(Boolean)
  for (const sha of positionals) {
    console.log(`${sha}`)
    const child = overlayCommit(sha)
    console.log(`  overlay commit ${child}`)
    await push(child, sha)
    const imageRef = await toolchainImage(child)
    const { id, instance } = await runInstance({ mode: "replay", revision: child, imageRef, ...(jobs ? { jobs } : {}) })
    await record(sha, id, instance)
  }
}
