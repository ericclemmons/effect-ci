#!/usr/bin/env node
// This example on the effect-ci host's own program, on this machine. Each host step runs in its own
// Docker container (linux/amd64, as on Cloudflare) from one image, with its own checkout. The
// pieces are the host's:
//
// - standaloneProgram: `project workflow` plans the project with the published CLI in its
//   container; each planned check then runs `effect-ci run <check>` in a container of its own.
// - runSuperseded and BranchState: the Cloudflare runner's per-check supersession, with an
//   in-memory coordinator per branch and changes from `git diff`.
//
// The runs mirror scripts/cloudflare-proof.ts:
//
//   1. main, commit 0: the protected branch's run records what each check reads.
//   2. feature, commit 1 changes a/ and b/: its run starts both checks, each in its own container.
//   3. feature, commit 2 changes only a/, while both checks run. check-a is cancelled in run 1 and
//      runs in run 2. check-b keeps running in run 1, and run 2 takes its result.
//   4. main, commit 3 lands while main's checks run: nothing is cancelled.
//
// Needs Docker. Writes the output to data/host-run.txt.
//   node scripts/host-proof.ts
import * as CI from "@effect-ci/ci"
import * as Supersede from "@effect-ci/ci/supersede"
import * as Effect from "effect/Effect"
import { execFile, execFileSync } from "node:child_process"
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { isCheckRun, standaloneProgram } from "../../../apps/effect-ci/src/standalone-program.ts"
import { BranchState, runSuperseded, type BranchEvent, type SupersedeRun } from "../../../packages/cloudflare/src/branch-supersede.ts"

const example = fileURLToPath(new URL("..", import.meta.url))
const cliVersion = process.env.EFFECT_CI_CLI_VERSION ?? "0.1.38"
const image = `effect-ci-host-proof:${cliVersion}`
const checkSeconds = 25
const root = "/workspace/repository"
const started = Date.now()
const lines: Array<string> = []
const say = (line: string) => {
  const stamped = `${String(Math.round((Date.now() - started) / 1000)).padStart(4)}s ${line}`
  lines.push(stamped)
  console.log(stamped)
}

// The host's image: the published CLI (and its Linux tracer) preinstalled, as a host image would have it.
execFileSync("docker", ["build", "--quiet", "--platform", "linux/amd64", "-t", image, "-"], {
  input: [
    "FROM node:24-trixie-slim",
    "RUN apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install --yes -qq --no-install-recommends ca-certificates git >/dev/null && rm -rf /var/lib/apt/lists/*",
    `RUN npm install --global --no-fund --no-audit --loglevel=error effect-ci@${cliVersion}`,
    "RUN ln -s \"$(npm root --global)/effect-ci/trace/linux-x64/effect-ci-trace\" /usr/local/bin/effect-ci-trace",
    "RUN git config --system --add safe.directory '*' && mkdir -p /workspace && chown node:node /workspace",
  ].join("\n"),
  stdio: ["pipe", "ignore", "inherit"],
})

// A fresh checkout of the example, as its own Git repository.
const directory = mkdtempSync(join(tmpdir(), "effect-ci-supersede-host-"))
for (const path of [".agents", "a", "b", "check.mjs"]) cpSync(join(example, path), join(directory, path), { recursive: true })
const git = (...args: Array<string>) => execFileSync("git", args, { cwd: directory, encoding: "utf8" }).trim()
git("init", "-q", "-b", "main")
git("config", "user.email", "ci@example.com")
git("config", "user.name", "CI")
git("add", "-A")
git("commit", "-qm", "commit 0")
const commit = (message: string, changes: Record<string, string>) => {
  for (const [path, text] of Object.entries(changes)) writeFileSync(join(directory, path), text)
  git("add", "-A")
  git("commit", "-qm", message)
  return git("rev-parse", "HEAD")
}

const docker = (args: ReadonlyArray<string>) => new Promise<{ exitCode: number; stdout: string; stderr: string }>(resolve =>
  execFile("docker", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }, (error, stdout, stderr) =>
    resolve({ exitCode: error ? (typeof error.code === "number" ? error.code : 1) : 0, stdout, stderr })))
const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`

// One in-memory coordinator per branch: the BranchCoordinator Durable Object's state.
const memory = () => {
  const values = new Map<string, unknown>()
  return {
    get: async (key: string | Array<string>) => typeof key === "string" ? structuredClone(values.get(key))
      : new Map(key.filter(k => values.has(k)).map(k => [k, structuredClone(values.get(k))])),
    put: async (key: string | Record<string, unknown>, value?: unknown) => {
      if (typeof key === "string") values.set(key, structuredClone(value))
      else for (const [k, v] of Object.entries(key)) values.set(k, structuredClone(v))
    },
    delete: async (key: string | Array<string>) => {
      for (const k of typeof key === "string" ? [key] : key) values.delete(k)
      return true
    },
    list: async ({ prefix = "" }: { prefix?: string } = {}) =>
      new Map([...values].filter(([k]) => k.startsWith(prefix)).sort(([a], [b]) => a.localeCompare(b))),
  } as unknown as ConstructorParameters<typeof BranchState>[0]
}
/** Push-driven, as the host's BranchCoordinator is: new heads and finished attempts go to its listeners. */
class EventedState extends BranchState {
  readonly listeners = new Set<(event: BranchEvent) => void>()
  override async push(commit: string) {
    const previous = await super.push(commit)
    if (previous !== commit && await this.head() === commit) this.emit({ head: commit })
    return previous
  }
  override async update(id: string, patch: Parameters<BranchState["update"]>[1]) {
    await super.update(id, patch)
    const attempt = patch.state && patch.state !== "running" ? await this.attempt(id) : undefined
    if (attempt) this.emit({ attempt })
  }
  emit(event: BranchEvent) { for (const listener of [...this.listeners]) listener(event) }
  async watch() {}
  async unwatch() {}
}
const branches = { main: new EventedState(memory()), feature: new EventedState(memory()) }
const changes = async (from: string, to: string) => Supersede.commitChanges(directory, from, to)
const supersede = (branch: "main" | "feature"): SupersedeRun => ({
  coordinator: branches[branch], branch, protected: branch === "main", changes, check: isCheckRun, environment: "local",
  ...(branch === "main" ? {} : { fallback: branches.main }),
  subscribe: async listener => {
    branches[branch].listeners.add(listener)
    return async () => { branches[branch].listeners.delete(listener) }
  },
})

const containers: Array<string> = []
/** One host run of `revision` on `branch`: the host's program, each step in a container of its own. */
const hostRun = async (label: string, branch: "main" | "feature", revision: string): Promise<"passed" | "failed"> => {
  const options = supersede(branch)
  // A run hands its commit to its branch when it starts (planWorkspaceFanout).
  await options.coordinator.push(revision)
  const perStep = new Map<string, Promise<string>>()
  const containerFor = (stepId: string) => {
    let name = perStep.get(stepId)
    if (!name) {
      const container = `effect-ci-${label}-${stepId}`.replace(/[^a-zA-Z0-9_.-]/g, "-")
      containers.push(container)
      name = (async () => {
        await docker(["rm", "-f", container])
        const run = await docker(["run", "-d", "--platform", "linux/amd64", "--name", container, "--user", "node",
          "-e", `CHECK_SECONDS=${checkSeconds}`, "-v", `${directory}:/source:ro`, image, "sleep", "infinity"])
        if (run.exitCode !== 0) throw Error(run.stderr)
        // Its own checkout of the run's commit, in the run's image: no snapshot.
        const clone = await docker(["exec", container, "sh", "-c", `git clone -q /source ${root} && git -C ${root} checkout -q ${revision}`])
        if (clone.exitCode !== 0) throw Error(clone.stderr)
        say(`${label} ${stepId}: container ${container}`)
        return container
      })()
      perStep.set(stepId, name)
    }
    return name
  }
  const exec = async (stepId: string, cwd: string, command: string) =>
    docker(["exec", "-w", cwd, await containerFor(stepId), "/bin/sh", "-c", command])
  const program = standaloneProgram(".", [], undefined, undefined, undefined, undefined, undefined, { containers: 20 })
  try {
    await CI.runPromise(program.workflow, {
      output: "silent",
      ci: true,
      source: { checkout: Effect.succeed(CI.Workspace.local(root)) },
      workspaceFileSystem: {
        readFile: (workspace, path, stepId) => Effect.promise(async () => {
          const result = await exec(stepId, workspace.cwd, `cat ${quote(path)}`)
          return result.exitCode === 0 ? result.stdout : undefined
        }),
        exists: (workspace, path, stepId) => Effect.promise(async () =>
          (await exec(stepId, workspace.cwd, `test -e ${quote(path)}`)).exitCode === 0),
      },
      executor: {
        execute: ({ command, stepId, workspace }) => Effect.promise(async () => isCheckRun(stepId, command)
          ? runSuperseded(options, {
              stepId, command, root, cwd: workspace.cwd, run: label, commit: revision,
              execute: text => exec(stepId, workspace.cwd, text),
              readFile: async path => {
                const result = await exec(stepId, workspace.cwd, `cat ${quote(path)}`)
                return result.exitCode === 0 ? result.stdout : undefined
              },
              interrupt: async () => { await docker(["kill", await containerFor(stepId)]) },
            })
          : exec(stepId, workspace.cwd, command)),
      },
      onEvent: event => {
        if (event.type === "step.status" && ["running", "complete", "failed", "reused"].includes(event.status))
          say(`${label} ${event.stepId}: ${event.status}`)
      },
    })
    say(`${label} (${branch} ${Supersede.short(revision)}): passed`)
    return "passed"
  } catch (error) {
    const detail = error instanceof CI.CommandError ? `${error.stepId} exit ${error.exitCode}` : String(error).split("\n")[0]
    say(`${label} (${branch} ${Supersede.short(revision)}): failed (${detail})`)
    return "failed"
  }
}

try {
  const commit0 = git("rev-parse", "HEAD")
  say(`main ${Supersede.short(commit0)}: commit 0`)
  await hostRun("run0", "main", commit0)

  git("checkout", "-q", "-b", "feature")
  const commit1 = commit("commit 1", { "a/input.txt": "a1\n", "b/input.txt": "b1\n" })
  say(`feature ${Supersede.short(commit1)}: commit 1 changes a/ and b/`)
  const run1 = hostRun("run1", "feature", commit1)
  // Push commit 2 once both checks of run 1 are running.
  while ((await branches.feature.timeline()).filter(line => line.includes("running on")).length < 2) await new Promise(r => setTimeout(r, 500))
  const commit2 = commit("commit 2", { "a/input.txt": "a2\n" })
  say(`feature ${Supersede.short(commit2)}: commit 2 changes only a/`)
  const run2 = hostRun("run2", "feature", commit2)
  const outcomes = await Promise.all([run1, run2])

  git("checkout", "-q", "main")
  const commit3 = commit("commit 3", { "a/input.txt": "main a\n" })
  const run3 = hostRun("run3", "main", commit3)
  while ((await branches.main.timeline()).filter(line => line.includes(`${Supersede.short(commit3)} [`) && line.includes("running on")).length < 2) await new Promise(r => setTimeout(r, 500))
  const commit4 = commit("commit 4", { "b/input.txt": "main b\n" })
  say(`main ${Supersede.short(commit4)}: commit 4 lands while main's checks run`)
  await branches.main.push(commit4)
  await run3

  for (const [branch, state] of Object.entries(branches)) {
    lines.push("", `${branch} coordinator timeline:`)
    for (const line of await state.timeline()) lines.push(`  ${line.slice(24)}`)
  }
  console.log(lines.slice(lines.indexOf("")).join("\n"))
  writeFileSync(join(example, "data/host-run.txt"), lines.join("\n") + "\n")
  if (outcomes[1] !== "passed") process.exitCode = 1
} finally {
  await Promise.all(containers.map(container => docker(["rm", "-f", container])))
  rmSync(directory, { recursive: true, force: true })
}
