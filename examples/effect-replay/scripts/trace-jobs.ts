#!/usr/bin/env node
// Traces what each check.yml job reads, locally: every job runs once under effect-ci-trace (fspy)
// in a linux/arm64 Container built from trace/Dockerfile (the replay's toolchain), from a fresh
// copy of an installed checkout of the commit. Nothing runs on Cloudflare.
//
//   node scripts/trace-jobs.ts <sha> [--jobs "Static,Types (Check)"] [--slot 0]   # "a|b" for names with commas
//   node scripts/trace-jobs.ts <sha> --projects node|deno|bun [--only a,b]   # one run per vitest project (L3)
//   node scripts/trace-jobs.ts spotcheck <sha>... --jobs "…" [--slot 1]       # pushes in order through effect-ci's trace cache
//   node scripts/trace-jobs.ts pack data/traces/<sha12>                        # → data/traces/<sha12>.jsonl.gz, the committed form
//
// Writes data/traces/<sha>/<job>.json: the job's exit code, seconds, and the repo-relative files
// it read and folders it listed (node_modules reads stand in as the lockfile).
import { execFileSync, spawnSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { parseArgs } from "node:util"
import zlib from "node:zlib"
import { jobs, usesDocker, type Job } from "../.cloudflare/ci/workflow.ts"

const here = path.dirname(path.dirname(new URL(import.meta.url).pathname))
const { values, positionals } = parseArgs({ allowPositionals: true, options: {
  jobs: { type: "string" }, slot: { type: "string", default: "0" }, projects: { type: "string" }, only: { type: "string" },
  "keep-going": { type: "boolean" }, force: { type: "boolean" },
} })
if (positionals[0] === "pack") {
  const directory = positionals[1]!.replace(/\/$/, "")
  const lines = fs.readdirSync(directory).filter(f => f.endsWith(".json") && !f.startsWith("_")).sort()
    .map(f => JSON.stringify(JSON.parse(fs.readFileSync(path.join(directory, f), "utf8"))))
  fs.writeFileSync(`${directory}.jsonl.gz`, zlib.gzipSync(lines.join("\n") + "\n", { level: 9 }))
  console.log(`${directory}.jsonl.gz: ${lines.length} traces`)
  process.exit(0)
}
const spot = positionals[0] === "spotcheck"
const spotShas = spot ? positionals.slice(1) : []
let sha = spot ? spotShas[0]! : positionals[0]!
if (!sha || !/^[0-9a-f]{40}$/.test(sha)) throw Error("usage: trace-jobs.ts <40-char sha> [--jobs …] [--projects node|deno|bun]")
const image = "effect-replay-trace:arm64"
const name = `effect-trace-${values.slot}`
const outDirectory = path.join(here, "data", "traces", spot ? "spotcheck" : sha.slice(0, 12))
const rawDirectory = path.join(here, ".cache", "traces", spot ? "spotcheck" : sha.slice(0, 12))
fs.mkdirSync(outDirectory, { recursive: true })
fs.mkdirSync(rawDirectory, { recursive: true })

const out = `/traces/${path.basename(rawDirectory)}`
const docker = (args: ReadonlyArray<string>, options: { input?: string; quiet?: boolean } = {}) =>
  execFileSync("docker", args, { encoding: "utf8", maxBuffer: 1 << 28, input: options.input, stdio: [options.input === undefined ? "ignore" : "pipe", "pipe", options.quiet ? "pipe" : "inherit"] }).trim()
const sh = (script: string, user: "root" | "runner" = "root") => docker(["exec", "-i", "-u", user, name, "bash", "-eo", "pipefail", "-s"], { input: script })
const slug = (job: string) => job.replace(/[^A-Za-z0-9.@-]+/g, "_").replace(/^_|_$/g, "")

// ── The Container: one per slot, 4 CPUs like standard-4, its own dockerd for testcontainers ──
function ensureContainer() {
  const state = spawnSync("docker", ["inspect", "-f", "{{.State.Running}} {{range .Mounts}}{{.Destination}},{{end}}", name], { encoding: "utf8" }).stdout.trim()
  if (!(state.startsWith("true") && state.includes("/traces,"))) {
    spawnSync("docker", ["rm", "-f", name], { stdio: "ignore" })
    const cpus = Number(values.slot) * 4
    docker(["run", "-d", "--privileged", "--name", name, `--cpuset-cpus=${cpus}-${cpus + 3}`, "--shm-size=2g",
      "-v", "effect-trace-pnpm-store:/opt/pnpm-store", "-v", `effect-trace-docker-${values.slot}:/var/lib/docker`,
      "-v", `effect-trace-workspace-${values.slot}:/workspace`, "-v", `${path.dirname(rawDirectory)}:/traces`, image])
  }
  // localhost is 127.0.0.1 only, as on GitHub's Ubuntu runners. Docker also maps it to ::1, where
  // Vite's dev server listens while the UI tests fetch 127.0.0.1.
  sh(String.raw`sed 's/^\(::1\s\+\)localhost\s\+/\1/' /etc/hosts > /tmp/hosts && cat /tmp/hosts > /etc/hosts`)
  sh("chown runner:runner /workspace /opt/pnpm-store;  pgrep -x dockerd > /dev/null || { rm -f /var/run/docker.pid; setsid dockerd > /var/log/dockerd.log 2>&1 < /dev/null & }")
}

const env = [
  "export HOME=/home/runner USER=runner CI=true",
  "export PATH=/opt/node-default/bin:/home/runner/.cargo/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
  "export PLAYWRIGHT_BROWSERS_PATH=/ms-playwright",
  "export pnpm_config_store_dir=/opt/pnpm-store npm_config_store_dir=/opt/pnpm-store",
].join("\n")

/** /workspace/base: the commit, installed once at /workspace/repository (pnpm records absolute
 * patch paths), then copied aside. A shallow fetch from GitHub, as a replayed job does. */
function prepareBase() {
  const at = spawnSync("docker", ["exec", "-u", "runner", name, "git", "-C", "/workspace/base", "rev-parse", "HEAD"], { encoding: "utf8" }).stdout.trim()
  if (at === sha && spawnSync("docker", ["exec", name, "test", "-e", "/workspace/base/.installed"]).status === 0) return
  const started = Date.now()
  sh(`${env}
sudo rm -rf /workspace/base /workspace/repository
mkdir -p /workspace/repository
cd /workspace/repository
git init -q && git remote add origin https://github.com/Effect-TS/effect.git
git fetch -q --depth=1 origin ${sha} && git -c advice.detachedHead=false checkout -q FETCH_HEAD
pnpm install --frozen-lockfile --reporter=append-only > /workspace/install.log 2>&1 || { tail -40 /workspace/install.log; exit 1; }
git status --short | head -5; echo .installed >> .git/info/exclude
cd /workspace && cp -a repository base && touch base/.installed`, "runner")
  console.log(`base ${sha.slice(0, 12)} installed in ${((Date.now() - started) / 1000).toFixed(0)}s`)
}

/** check.yml's pre-pull step, untraced: the inner dockerd pulls the test images once per volume. */
function pullTestImages() {
  sh(`for i in $(seq 1 300); do docker info > /dev/null 2>&1 && break; sleep 0.2; done
for ref in ghcr.io/tursodatabase/libsql-server:main postgres:14-alpine mysql:lts vitess/vttestserver:mysql80 redis:alpine coredns/coredns:1.14.7; do
  docker image inspect "$ref" > /dev/null 2>&1 || docker pull -q "$ref" > /dev/null 2>&1 || docker pull -q --platform linux/amd64 "$ref" > /dev/null || echo "could not pull $ref"
done`)
}

interface Traced { readonly name: string; readonly script: string; readonly docker: boolean }
const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`
/** The job's steps as one bash -eo pipefail script, as .cloudflare/ci/run.sh runs them, minus the pre-pull. */
const jobScript = (job: Job, steps = job.steps.filter(step => !(usesDocker(job) && step === job.steps[0]))) => [
  ...Object.entries(job.env ?? {}).map(([key, value]) => `export ${key}=${quote(value)}`),
  ...(job.node ? [`export PATH=/opt/node-${job.node}/bin:$PATH`] : []),
  ...(job.directory ? [`cd ${job.directory}`] : []),
  ...steps,
].join("\n")

/** A fresh copy of the installed checkout, then the job under effect-ci-trace. */
/** A fresh copy per job; vitest projects of one runtime share a copy (copying 2.8 GB takes ~25s, a project ~5s). */
function traceOne(traced: Traced, fresh = true) {
  const file = path.join(outDirectory, `${slug(traced.name)}.json`)
  if (fs.existsSync(file) && !values.force) { console.log(`= ${traced.name} (already traced)`); return }
  if (traced.docker) pullTestImages()
  const id = slug(traced.name)
  if (fresh || spawnSync("docker", ["exec", name, "test", "-d", "/workspace/repository/.git"]).status !== 0)
    sh(`rm -rf /workspace/repository && cp -a /workspace/base /workspace/repository && rm -f /workspace/repository/.installed`, "root")
  fs.writeFileSync(path.join(rawDirectory, `${id}.sh`), `${env}\n${traced.script}\n`)
  console.log(`> ${traced.name}`)
  const started = Date.now()
  const run = spawnSync("docker", ["exec", "-u", "runner", "-w", "/workspace/repository", name,
    "effect-ci-trace", `${out}/${id}.raw.json`, "bash", "--noprofile", "--norc", "-eo", "pipefail", `${out}/${id}.sh`], { encoding: "utf8", maxBuffer: 1 << 28 })
  const seconds = (Date.now() - started) / 1000
  fs.writeFileSync(path.join(rawDirectory, `${id}.log`), `${run.stdout}\n--- stderr ---\n${run.stderr}`)
  sh(`/opt/node-default/bin/node ${out}/inputs.mjs /workspace/repository ${out}/${id}.raw.json ${out}/${id}.json ${seconds}`)
  if (fresh) sh("rm -rf /workspace/repository")
  const result = JSON.parse(fs.readFileSync(path.join(rawDirectory, `${id}.json`), "utf8"))
  fs.writeFileSync(file, JSON.stringify({ sha, job: traced.name, script: traced.script, ...result }))
  console.log(`  ${traced.name}: exit ${result.exitCode} in ${seconds.toFixed(0)}s, ${result.files.length} files, ${result.dirs.length} dirs`
    + (result.exitCode ? `\n${run.stdout.slice(-1500)}${run.stderr.slice(-1500)}` : ""))
}

/** The vitest projects a runtime's whole-repo test job runs, from `vitest list` (L3). */
function projectsOf(runtime: string): ReadonlyArray<string> {
  const list = { node: "EFFECT_UI_TESTS=0 pnpm vitest list --filesOnly --json", deno: "EFFECT_UI_TESTS=0 deno task test list --filesOnly --json",
    bun: "EFFECT_UI_TESTS=0 bun run --bun vitest list --filesOnly --json" }[runtime]
  sh("rm -rf /workspace/repository && cp -a /workspace/base /workspace/repository")
  const out = sh(`${env}\nexport EFFECT_INTEGRATION_TESTS=1 EFFECT_MSSQL_INTEGRATION_TESTS=0\ncd /workspace/repository\n${list} 2>/dev/null`, "runner")
  const files: Array<{ file: string; projectName: string }> = JSON.parse(out.slice(out.indexOf("[")))
  const counts = new Map<string, number>()
  for (const f of files) counts.set(f.projectName, (counts.get(f.projectName) ?? 0) + 1)
  fs.writeFileSync(path.join(outDirectory, `_projects-${runtime}.json`), JSON.stringify(Object.fromEntries(counts), null, 1))
  return [...counts.keys()]
}

fs.copyFileSync(path.join(here, "trace", "inputs.mjs"), path.join(rawDirectory, "inputs.mjs"))
ensureContainer()
if (spot) {
  // effect-ci's trace cache, from origin/main, beside the spot-check script.
  fs.copyFileSync(path.join(here, "trace", "spotcheck.mjs"), path.join(rawDirectory, "spotcheck.mjs"))
  fs.mkdirSync(path.join(rawDirectory, "effect-ci"), { recursive: true })
  for (const file of ["trace.ts", "input-evidence-match.ts"])
    fs.writeFileSync(path.join(rawDirectory, "effect-ci", file), execFileSync("git", ["show", `origin/main:packages/ci/src/${file}`], { cwd: here, encoding: "utf8" }))
  const only = values.jobs!.split(values.jobs!.includes("|") ? "|" : ",")
  const results: unknown[] = fs.existsSync(path.join(here, "data", "spotcheck.json")) ? JSON.parse(fs.readFileSync(path.join(here, "data", "spotcheck.json"), "utf8")) : []
  sh("mkdir -p /workspace/effect-ci-cache && chown runner:runner /workspace/effect-ci-cache")
  for (const commit of spotShas) {
    sha = commit
    prepareBase()
    for (const job of jobs.filter(j => only.includes(j.name))) {
      if (usesDocker(job)) pullTestImages()
      const id = slug(job.name)
      fs.writeFileSync(path.join(rawDirectory, `${id}.sh`), `${env}\n${jobScript(job)}\n`)
      // A fresh copy of the installed checkout, with the shared cache store.
      sh(`rm -rf /workspace/repository
cp -a /workspace/base /workspace/repository
rm -f /workspace/repository/.installed
mkdir -p /workspace/repository/.effect-ci
cp -a /workspace/effect-ci-cache /workspace/repository/.effect-ci/cache`, "runner")
      const output = docker(["exec", "-u", "runner", "-w", "/workspace/repository", name, "/opt/node-default/bin/node", `${out}/spotcheck.mjs`, "/workspace/repository", job.name, `${out}/${id}.sh`], { quiet: true })
      sh(`rm -rf /workspace/effect-ci-cache
cp -a /workspace/repository/.effect-ci/cache /workspace/effect-ci-cache`, "runner")
      const line = JSON.parse(/SPOTCHECK (.*)/.exec(output)![1]!)
      console.log(`${commit.slice(0, 8)} ${job.name}: ${line.decision}${line.changed ? ` (${line.changed})` : ""} ${line.seconds.toFixed(0)}s${line.exitCode ? ` exit ${line.exitCode}` : ""}`)
      if (line.exitCode) console.log(output.slice(-3000))
      results.push({ sha: commit, ...line })
      fs.writeFileSync(path.join(here, "data", "spotcheck.json"), JSON.stringify(results, null, 1))
    }
  }
} else if (values.projects) {
  prepareBase()
  const runtime = values.projects
  const job = jobs.find(j => j.name === { node: "Test (Node)", deno: "Test (Deno)", bun: "Test (Bun)" }[runtime])!
  const projects = values.only ? values.only.split(",") : projectsOf(runtime)
  console.log(`${projects.length} ${runtime} projects`)
  const command = { node: (p: string) => `EFFECT_UI_TESTS=0 pnpm vitest run --project ${quote(p)} --max-concurrency=10`,
    deno: (p: string) => `EFFECT_UI_TESTS=0 deno task test --project ${quote(p)} --max-concurrency=10`,
    bun: (p: string) => `EFFECT_UI_TESTS=0 bun run --bun vitest run --project ${quote(p)} --max-concurrency=10` }[runtime]!
  for (const project of projects)
    traceOne({ name: `${job.name} [${project}]`, script: jobScript({ ...job, steps: [job.steps[0]!, command(project)] }), docker: true }, project === projects[0])
} else {
  prepareBase()
  const only = values.jobs?.split(values.jobs.includes("|") ? "|" : ",")
  for (const job of jobs.filter(j => !only || only.includes(j.name)))
    traceOne({ name: job.name, script: jobScript(job), docker: usesDocker(job) })
}
