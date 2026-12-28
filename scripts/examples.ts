// Runs examples as a host does, on this machine: a commit goes through the queue, lands and runs on main; an empty
// commit after it has to reuse every check, and so does one on a branch. The host's program, the CLI, the tracer and the reuse decision are the
// real ones; each Container is a fresh clone in a folder of its own, and each round counts the ones it started.
// No Docker, no Cloudflare, no login.
//
//   node scripts/examples.ts [name...] [--against <commit or saved run>] [--release <version>] [--out <folder>] [-v]
//
// `--against <commit>` runs that commit first, its effect-ci and its examples, and shows both side by side.
// Each example is also copied out and installed as a user would, with effect-ci as npm would publish it from this
// checkout, or an exact `--release <version>` from npm, and run there with its own command.
// It exits 1 when something is wrong that wasn't there; without it, when anything is wrong.
// `--tasks shared` keeps Vite+'s task results between the runs of `vite-plus-monorepo`, `--tasks apart` doesn't: the same commits either way,
// with each round's timeline.
// A run saved with `--out` can be compared with too: give its file.
import { execFile, execFileSync, spawnSync } from "node:child_process"
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { randomUUID } from "node:crypto"
import { once } from "node:events"
import { createServer } from "node:http"
import { createRequire } from "node:module"
import type { AddressInfo } from "node:net"
import { homedir, tmpdir } from "node:os"
import { delimiter, dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { parseArgs, stripVTControlCharacters } from "node:util"
import * as CI from "@effect-ci/ci"
import * as CIInternal from "@effect-ci/ci/internal"
import { broughtPath } from "@effect-ci/ci/kept-build"
import * as Supersede from "@effect-ci/ci/supersede"
import { traceBinary } from "@effect-ci/ci/trace"
import * as Effect from "effect/Effect"
import { runEnvironment } from "../apps/effect-ci/src/deploy-credentials.ts"
import { answers, type KeptPlan } from "../apps/effect-ci/src/kept-plan.ts"
import { taskCacheRequest, taskResults, type TaskCacheStore } from "../apps/effect-ci/src/task-cache.ts"
import { checkRunMarker, standaloneProgram, type AskedCommand, type RunPlan } from "../apps/effect-ci/src/standalone-program.ts"
import { approvedResult, BranchState, branchSupersede, reusedResult, runSuperseded, type SupersedeRun } from "../packages/cloudflare/src/branch-supersede.ts"
import { clearedFirst } from "../packages/cloudflare/src/shared-tasks.ts"
import { pack } from "../packages/effect-ci/pack.ts"
import { nameDownloadableRelease } from "./downloadable-release.ts"

/** One more run, on main, for what else the example promises. */
interface Then {
  readonly what: string
  /** A commit that changes this file, or the first in this folder with that text. */
  readonly edit?: readonly [file: string, from: string, to: string]
  /** Files it adds in the same commit. */
  readonly adds?: Readonly<Record<string, string>>
  /** The answer to its approvals. */
  readonly no?: true
  readonly fails?: true
  /** The only checks that run again. */
  readonly checks?: ReadonlyArray<string>
  readonly prints?: string
  readonly neverPrints?: string
  /** How many times a person is asked. */
  readonly asks?: number
  /** An empty commit right after it asks nobody, and starts this many Containers. */
  readonly empty?: number
  /** Every check runs in the queue too. Pushed again as a user does, through the queue: an empty commit and a README change right after it run nothing. */
  readonly settles?: true
  /** The queue runs it first, as for a push. */
  readonly queued?: true
}
interface Example {
  readonly secrets?: Readonly<Record<string, string>>
  /** Stand-ins for the package scripts that need an account. */
  readonly scripts?: Readonly<Record<string, string>>
  readonly asks?: number
  /** What a user runs in a copy, when `ci run` alone needs names. */
  readonly names?: ReadonlyArray<string>
  readonly then?: ReadonlyArray<Then>
  /** With --lifecycle: the source file a pull request's changes go into. */
  readonly life?: string
  /** Why a rerun where nothing changed is only a note for it: a changed file must still run the check. */
  readonly reruns?: string
}

/** The queue builds. Main's deploy starts with the same build. */
const deployOnMain = `import * as CI from "effect-ci"

export const build = CI.step("build", function* () {
  yield* (yield* CI.workspace).exec("pnpm run build")
})

export const deploy = CI.step("deploy", function* () {
  yield* build
  yield* (yield* CI.workspace).exec("test -f .cloudflare/output/v1/workers/default/bundle/index.js")
})

export default CI.on({ Push: ({ branch }) => branch === "main" ? deploy : build, MergeQueue: build })
`

/** macOS hides what some of the build's programs read, so there it builds again. */
const ships = process.platform === "linux" ? { prints: "same commit" } : {}

/** The build, then a deploy that fails when the app isn't there, or a source map is. */
const shipsWithoutMaps = `import * as CI from "effect-ci"

export const build = CI.step("build", function* () {
  return yield* (yield* CI.workspace).exec("pnpm run build")
})

export const deploy = CI.step("deploy", function* () {
  const app = yield* build
  yield* app.exec("test -f .cloudflare/output/v1/workers/default/bundle/index.js")
  yield* app.exec("test -z \\"$(find .cloudflare/output -name '*.map')\\"")
})

export default CI.on({ Push: () => deploy, MergeQueue: () => deploy })
`

/** What the deploy does before its question, and the question. `empty`: only a run knows some of it, so on an empty commit a Container asks. */
const questions = Object.entries<readonly [before: string, title: string, empty: number]>({
  "another text is asked": ["", `"Ship it now?"`, 0],
  "a text from a file": ["", "`Ship ${yield* workspace.readFile(\"package.json\")}?`", 1],
  "a text from node:fs": ["", "`Ship ${existsSync(\"made-by-a-run\")}?`", 1],
  "a changed file decides": [`if (yield* workspace.changed(["README.md"])) yield* workspace.exec("echo changed")`, `"Ship it?"`, 1],
  "another step looks something up": ["const by = yield* who", "`Ship by ${by ?? \"you\"}?`", 1],
  "a caught failure": [`yield* workspace.exec("exit 1").pipe(Effect.catch(() => workspace.exec("echo caught")))`, `"Ship it after all?"`, 0],
}).map(([what, [before, title, empty]]): Then => ({ what, asks: 1, empty, adds: { ".agents/ci.ts": `import * as CI from "@effect-ci/ci"
import * as Effect from "effect/Effect"
import { existsSync } from "node:fs"

export const who = CI.step("who", function* () {
  return yield* (yield* CI.workspace).readFile("made-by-a-run")
})

export const deploy = CI.step("deploy", function* () {
  const workspace = yield* CI.workspace
  ${before}
  yield* CI.approval({ title: ${title} })
  yield* workspace.exec("echo cf deploy")
})

export default CI.on({ Push: () => deploy, MergeQueue: () => deploy })
` } }))

const examples: Readonly<Record<string, Example>> = {
  "zero-config": { life: "app/index.js", names: ["lint", "test", "build"] },
  "vite-react-cloudflare": { life: "src/main.tsx", names: ["lint", "build"], then: [{ what: "one source change reruns the checks", edit: ["src/main.tsx", "", "document.title += \".\"\n"], checks: ["build", "lint"], settles: true },
    { what: "the deploy never sees the source maps the build deleted", edit: ["package.json", "vp build", "vp build --sourcemap && find .cloudflare/output -name '*.map' -print -delete"], adds: { ".agents/ci.ts": shipsWithoutMaps }, prints: "index.js.map" },
    { what: "nor when only the deploy changed", edit: [".agents", "bundle/index.js", "bundle/index.js -a -d .cloudflare/output"] },
    { what: "main deploys the build that passed in the queue", adds: { ".agents/ci.ts": deployOnMain }, queued: true, checks: ["deploy"], ...ships },
    { what: "and builds in the queue only when the app changed", edit: ["src/App.tsx", "", "// changed\n"], queued: true, checks: ["deploy"], ...ships }] },
  "turborepo-cache": {},
  "turbo-ci": { names: ["lint", "test", "build"], then: [{ what: "one source change reruns its one check, and prints each task", edit: ["packages/core/src/index.ts", "", "// changed\n"], checks: ["turbo run lint test build"], prints: "@turbo-ci/web#test", settles: true },
    { what: "a task finds Git, and reads the README itself", edit: ["packages/web/package.json", "oxlint src", "oxlint src && git rev-parse --show-toplevel && grep -c Turborepo ../../README.md"], checks: ["turbo run lint test build"] },
    { what: "then a README change reruns it", edit: ["README.md", "", "\nTurborepo\n"], checks: ["turbo run lint test build"] }] },
  "vite-plus-monorepo": { names: ["lint", "test", "build"] },
  "node-npm": {},
  "workers-deploy": { secrets: { CLOUDFLARE_API_TOKEN: "made-up-for-this-run" }, scripts: { deploy: "cf deploy --prebuilt --mode production --dry-run", smoke: "node --eval \"console.log('smoke test')\"" },
    // The two: a plan, which a host keeps and this doesn't, and the question.
    then: [{ what: "its build asks for updates first: with the same answer, only the question runs again", adds: { ".agents/ci.ts": readFileSync(new URL("../examples/workers-deploy/.agents/ci/content-updates.ts", import.meta.url), "utf8") }, checks: ["deploy"], empty: 2 }] },
  "supersede-by-inputs": { then: [{ what: "a change in a/ reruns only check-a", edit: ["a/input.txt", "", "changed\n"], checks: ["check-a"], settles: true }] },
  "approval-split": { asks: 2, then: [{ what: "another empty commit", asks: 0, empty: 0 }, { what: "a no stops the deploy", edit: ["README.md", "", "\n"], no: true, fails: true, neverPrints: "echo cf deploy" }, ...questions] },
  "rollback-compensation": { then: [{ what: "a failed deploy is rolled back", edit: [".agents", "echo deploy", "exit 1"], fails: true, prints: "echo rollback" }] },
  "secure-secrets": { secrets: { GITHUB_TOKEN: "made-up-for-this-run" } },
}

interface Round { readonly name: string; readonly seconds: number; readonly ran: ReadonlyArray<string>; readonly reused: ReadonlyArray<string>; readonly asked: number; readonly containers: number; readonly tasks?: { readonly ran: ReadonlyArray<string>; readonly replayed: ReadonlyArray<string> }; readonly wrong: ReadonlyArray<string>; readonly notes?: ReadonlyArray<string>
  /** Each command and reuse, in ms since the round started: the round's timeline. */
  readonly steps?: ReadonlyArray<{ readonly step: string; readonly what: "plan" | "machine" | "install" | "work" | "reused" | "tasks" | "store"; readonly start: number; readonly end: number }> }
/** On a Mac, a step that ran a program whose reads macOS hides isn't reused: best effort there, so a rerun is a note. */
const rerunsBecause = (example: Example) => example.reruns ?? (process.platform === "darwin" ? "macOS hides what some programs read, so the step runs again" : undefined)

const { values, positionals } = parseArgs({ allowPositionals: true, options: { out: { type: "string" }, against: { type: "string" }, release: { type: "string" }, lifecycle: { type: "boolean" }, tasks: { type: "string" }, verbose: { type: "boolean", short: "v" } } })
if (!values.verbose) console.info = () => {}
const repository = fileURLToPath(new URL("..", import.meta.url)), cli = join(repository, "packages/cli/src/hosted.ts"), root = "/workspace/repository"
const tracer = traceBinary()
if (!tracer) throw new Error("There is no tracer for this machine")
const unknown = positionals.filter((name) => !(name in examples))
if (unknown.length) throw new Error(`Not set up here: ${unknown.join(", ")}. There are: ${Object.keys(examples).join(", ")}`)

const temporaries: Array<string> = []
const temporary = () => { const path = realpathSync(mkdtempSync(join(tmpdir(), "effect-ci-examples-"))); temporaries.push(path); return path }

// An empty home and only these variables: nothing here can sign in to Cloudflare, npm or GitHub. Downloads are kept.
const home = temporary(), bin = join(home, "bin")
mkdirSync(bin)
symlinkSync(process.execPath, join(bin, "node"))
for (const tool of ["npm", "npx", "pnpm"]) {
  const found = [dirname(process.execPath), ...(process.env.PATH ?? "").split(delimiter)].map((folder) => join(folder, tool)).find((path) => existsSync(path))
  // A script that runs it where it lies: a shim (pnpm on a GitHub runner) finds its files next to itself.
  if (found) { writeFileSync(join(bin, tool), `#!/bin/sh\nexec '${found}' "$@"\n`); chmodSync(join(bin, tool), 0o755) }
}
// A host's CLI has helpers beside it: one looks at the checkout for it, one says what a check read and packs what a build wrote.
writeFileSync(join(bin, "effect-ci"), "#!/bin/sh\nexit 1\n"); chmodSync(join(bin, "effect-ci"), 0o755)
for (const [program, path] of [["folder-look-main", "ci/src"], ["check-reads-main", "cloudflare/src"]] as const)
  writeFileSync(join(bin, `${program}.js`), `import ${JSON.stringify(new URL(`../packages/${path}/${program}.ts`, import.meta.url).href)}\n`)
const clean = { HOME: home, PATH: [bin, "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(delimiter), TMPDIR: tmpdir(), CI: "true",
  // A host runs its own CLI, not the one the project installs.
  EFFECT_CI_NO_LOCAL: "1",
  npm_config_cache: join(homedir(), ".npm"), npm_config_store_dir: join(homedir(), "Library/pnpm/store") }

/** The host's plan sandbox: its own code in workerd, reading a commit's files from a folder. */
const planSandbox = async () => {
  const app = createRequire(join(repository, "apps/effect-ci/package.json")), plugin = realpathSync(join(repository, "apps/effect-ci/node_modules/@cloudflare/vite-plugin"))
  const { Miniflare } = app(app.resolve("miniflare", { paths: [plugin] })), { build } = app("esbuild")
  const { outputFiles } = await build({ bundle: true, write: false, format: "esm", target: "esnext", external: ["cloudflare:workers", "node:*"], stdin: { loader: "ts", resolveDir: join(repository, "apps/effect-ci/src"), contents: `
import { planInIsolate } from "./plan-isolate.ts"
import { planEvent } from "./plan-manifest.ts"
export default { fetch: async (request, env) => {
  const { folder, run, ...options } = await request.json()
  const read = async (path) => {
    const response = await fetch("http://files/", { method: "POST", body: JSON.stringify([folder, path]) })
    if (response.status === 404) return { absent: true }
    return response.headers.get("kind") === "dir" ? { dir: await response.json() } : { file: new Uint8Array(await response.arrayBuffer()) }
  }
  return Response.json(await planInIsolate({ ...options, loader: env.LOADER, read, event: planEvent(run) }))
} }` } })
  const file = async (request: Request) => {
    const path = join(...await request.json() as [string, string])
    if (!existsSync(path)) return new Response(null, { status: 404 })
    return statSync(path).isDirectory() ? Response.json(readdirSync(path).filter((name) => name !== "node_modules" && name !== ".git"), { headers: { kind: "dir" } }) : new Response(readFileSync(path))
  }
  const worker = new Miniflare({ workers: [{ config: { name: "plan", compatibilityDate: "2026-10-07", compatibilityFlags: ["nodejs_compat"], env: { LOADER: { type: "worker-loader" } },
    manifest: { mainModule: "index.js", modules: { "index.js": { type: "esm", contents: outputFiles[0].text } } } }, dev: { outboundService: { type: "fetcher", handler: file } } }] })
  return { plan: async (asked: object) => (await worker.dispatchFetch("http://host/", { method: "POST", body: JSON.stringify(asked) })).json(), stop: () => worker.dispose() as Promise<void> }
}

/** The host's task cache on this machine. Each grant has an address of its own; every request takes as long as one to a store far away. */
const objects = new Map<string, Uint8Array>()
const bucket: TaskCacheStore = { get: async (name) => objects.get(name), put: async (name, bytes) => { objects.set(name, bytes) } }
const taskCache = async () => {
  const grants = new Map<string, readonly [TaskCacheStore, boolean]>()
  const server = createServer((request, response) => void (async () => {
    const [, grant, ...path] = request.url!.split("/"), chunks: Array<Buffer> = []
    for await (const chunk of request) chunks.push(chunk as Buffer)
    await new Promise((resolve) => setTimeout(resolve, Number(process.env.CACHE_LATENCY ?? 50)))
    const answer = await taskCacheRequest(new Request(`http://cache.ci/${path.join("/")}`, { method: request.method!, headers: request.headers as Record<string, string>, ...(chunks.length ? { body: Buffer.concat(chunks) } : {}) }),
      `/${path.join("/")}`, ...grants.get(grant!)!)
    response.writeHead(answer.status, Object.fromEntries(answer.headers)).end(Buffer.from(await answer.arrayBuffer()))
  })()).listen(0, "127.0.0.1")
  await once(server, "listening")
  return { serve: async (store: TaskCacheStore, write: boolean) => { const grant = randomUUID(); grants.set(grant, [store, write]); return `http://127.0.0.1:${(server.address() as AddressInfo).port}/${grant}` }, stop: () => { server.close(); server.closeAllConnections() } }
}

const storage = () => {
  const values = new Map<string, unknown>()
  return {
    get: async (key: string) => structuredClone(values.get(key)),
    put: async (key: string | object, value?: unknown) => { for (const [name, entry] of typeof key === "string" ? [[key, value] as const] : Object.entries(key)) values.set(name, structuredClone(entry)) },
    delete: async (keys: string | ReadonlyArray<string>) => { for (const name of [keys].flat()) values.delete(name) },
    list: async ({ prefix }: { prefix: string }) => new Map([...values].filter(([name]) => name.startsWith(prefix))),
  } as unknown as ConstructorParameters<typeof BranchState>[0]
}

const newBranch = () => Object.assign(new BranchState(storage()), { watch: async () => {}, unwatch: async () => {} })

const runExample = async (name: string, example: Example): Promise<ReadonlyArray<Round>> => {
  const origin = temporary(), machines = temporary(), secrets = example.secrets ?? {}
  const git = (...args: ReadonlyArray<string>) => execFileSync("git", ["-c", "user.name=examples", "-c", "user.email=examples@example.invalid", ...args], { cwd: origin, encoding: "utf8", env: clean }).trim()
  cpSync(join(repository, "examples", name), origin, { recursive: true, filter: (path) => !/\/(node_modules|\.effect-ci|dist)$/.test(path) })
  if (!existsSync(join(origin, ".gitignore"))) writeFileSync(join(origin, ".gitignore"), "node_modules\n.effect-ci\n")
  // Its lockfile is this repository's, or left to its user: a project of its own has one, unless it has no dependencies.
  const manifest = join(origin, "package.json")
  if (existsSync(manifest) && /"(\w+D|d)ependencies"|"workspaces"/.test(readFileSync(manifest, "utf8")) && !["package-lock.json", "pnpm-lock.yaml"].some((file) => existsSync(join(origin, file)))) {
    const text = readFileSync(manifest, "utf8")
    if (text.includes("workspace:")) writeFileSync(manifest, JSON.stringify({ ...JSON.parse(text), dependencies: {}, devDependencies: {} }, undefined, 2))
    await nameDownloadableRelease(origin)
    execFileSync(existsSync(join(origin, "pnpm-workspace.yaml")) ? "pnpm install --lockfile-only" : "npm install --package-lock-only", { cwd: origin, env: clean, shell: true, stdio: "pipe" })
  }
  if (example.scripts) {
    const project = JSON.parse(readFileSync(manifest, "utf8")) as { readonly scripts: Readonly<Record<string, string>> }
    writeFileSync(manifest, JSON.stringify({ ...project, scripts: { ...project.scripts, ...example.scripts } }, undefined, 2))
  }
  git("init", "-q", "-b", "main"); git("add", "-A"); git("commit", "-qm", "first")

  const branches = new Map<string, ReturnType<typeof newBranch>>(), landed: Array<string> = []
  const branch = (id: string) => branches.get(id) ?? branches.set(id, newBranch()).get(id)!
  const changes = async (from: string, to: string) => Supersede.commitChanges(origin, from, to)
  /** How main's last green run was planned, and what it asked: a landing it answers for starts no run. */
  let kept: KeptPlan | undefined
  /** The host's store of what builds wrote. */
  const builds = new Map<string, Buffer>(), keeping: Array<Promise<void>> = []

  const run = async (round: string, on: "branch" | "queue" | "main", { any, reuses, no, fails, checks, prints, neverPrints, asks: people, starts }: Partial<Then> & { readonly starts?: number; readonly reuses?: true; /** What runs is the example's own business. */ readonly any?: true } = {}): Promise<Round> => {
    const revision = git("rev-parse", "HEAD"), ref = on === "queue" ? `refs/effect-ci/queue/main/${revision}` : `refs/heads/${on === "main" ? "main" : "my-change"}`
    const queue = on === "queue" ? { queue: { base: "main" } } : {}
    const event = await runEnvironment({} as Parameters<typeof runEnvironment>[0], { instanceId: "", ref, revision, ...queue }, async () => {})
    const landings = async () => landed, subscribe = async () => async () => {}
    let options: SupersedeRun = { ...branchSupersede({ namespace: { getByName: branch } as unknown as DurableObjectNamespace, repository: name, revision, defaultBranch: "main", environment: "image",
      ref: on === "queue" ? undefined : ref, ...queue, landings, landed: landings, changes,
      // A host's queue knows the runs of the branch a commit was pushed to.
      ...(values.tasks ? { pushed: async (commit = revision) => ({ branch: "my-change", runs: [`branch ${commit}`] }) } : {}),
      // What it reads of these is compared, as on a host.
      variables: { plain: async () => event, given: async (names) => Object.fromEntries(names.map((name) => [name, secrets[name] ?? null])), seal: branch("seal") }, mainRun: async (run, commit) => run === `main ${commit}` && landed.includes(commit) })!, subscribe }

    const vitePlus = new Map<string, readonly [number, number]>(), taskRuns = { ran: new Set<string>(), replayed: new Set<string>() }, filling: Array<Promise<void>> = []
    if (values.tasks === "shared" || values.tasks === "correct") options = { ...options, tasks: { replay: async (from) => ({ VP_REMOTE_CACHE: "read", VP_REMOTE_CACHE_URL: await cache.serve(taskResults(bucket, from).store, false) }),
      fill: ({ from, commands, execute, record }) => {
        const began = Date.now(), results = taskResults(bucket, from, randomUUID())
        filling.push((async () => {
          const url = await cache.serve(results.store, true)
          for (const { command, cwd } of commands) if ((await execute(`cd '${cwd}' && export PATH="$PWD/node_modules/.bin:$PATH" VP_REMOTE_CACHE=read-write VP_REMOTE_CACHE_URL='${url}' && ${clearedFirst} && ${command}`)).exitCode) return
          await record(await results.keep())
          steps.push({ step: `${results.added()} new results`, what: "store", start: began - started, end: since() })
        })())
      } } }
    const containers = new Map<string, ReturnType<typeof start>>()
    const start = (stepId: string) => {
      // On a host the checkout is always at the same path, and Vite+ counts that path as an input. Here a check keeps its own.
      const workspace = values.tasks ? join(machines, stepId.replaceAll(/\W/g, "-")) : temporary(), directory = join(workspace, "repository")
      if (values.tasks) { rmSync(workspace, { recursive: true, force: true }); mkdirSync(workspace) }
      // As a host does: this one commit, on no branch, and no other branch or commit to ask Git for.
      mkdirSync(directory)
      for (const args of [["init", "-q"], ["remote", "add", "origin", origin], ["fetch", "-q", "--no-tags", "--depth=1", "origin", revision], ["checkout", "-q", "--force", "FETCH_HEAD"]])
        execFileSync("git", ["-C", directory, ...args], { env: clean })
      const path = (cwd: string, file: string) => (file.startsWith("/") ? file : join(cwd, file)).replace("/workspace", workspace)
      // A Container's paths and Linux's tools, in this folder.
      const execute = (command: string, given: Readonly<Record<string, string>> = {}) => new Promise<{ exitCode: number; stdout: string; stderr: string }>((resolve) => {
        const text = command.replaceAll(broughtPath, join(workspace, "brought")).replaceAll("/workspace", workspace).replaceAll("/opt/effect-ci/src/hosted.ts", cli).replaceAll("/usr/local/bin/effect-ci-trace", tracer).replaceAll("date +%s%3N", "echo 0").replaceAll("sha256sum", "cksum")
          // On a Mac, pnpm runs macOS's xattr on what it puts in a new store, and nothing sees what that reads: this machine's store.
          .replaceAll(/ p?npm_config_store_dir=\S+/g, "")
        execFile("/bin/sh", ["-c", text], { cwd: directory, encoding: "utf8", maxBuffer: 1e9, timeout: 600_000, env: { ...clean, ...event, ...given, ...(Object.keys(given).length ? { EFFECT_CI_ENV: Object.keys(given).join(",") } : {}) } },
          (error, stdout, stderr) => resolve({ exitCode: error ? typeof error.code === "number" ? error.code : 1 : `${stdout}${stderr}`.includes(CIInternal.noHelper) ? 1 : 0, stdout, stderr })).stdout?.on("data", (chunk: string) => {
            // When Vite+ was at work, for the timeline.
            if (/\$ vp |vp run: /.test(chunk)) vitePlus.set(workspace, [vitePlus.get(workspace)?.[0] ?? Date.now(), Date.now()])
          })
      })
      return { path, execute, readFile: async (file: string) => existsSync(path(root, file)) ? readFileSync(path(root, file), "utf8").replaceAll(workspace, "/workspace") : undefined,
        files: { keep: (file: string, size: number, record: (kept: { readonly key: string; readonly hash: string; readonly size: number }) => Promise<void>) => {
          const key = `${builds.size}`
          builds.set(key, readFileSync(path(root, file)))
          keeping.push(record({ key, size, hash: "" }))
        }, bring: async ({ key }: { readonly key: string }) => { writeFileSync(join(workspace, "brought"), builds.get(key)!); return true } } }
    }
    const container = (stepId: string) => containers.get(stepId) ?? containers.set(stepId, start(stepId)).get(stepId)!
    const ran = new Set<string>(), always = new Set<string>(), reused: Array<string> = [], printed: Array<string> = []
    let asked = 0, failure: unknown
    const check = (stepId: string, command: string) => ({ root, cwd: root, commit: revision, run: `${on} ${revision}`, stepId, command })
    const steps: Array<NonNullable<Round["steps"]>[number]> = [], since = () => Date.now() - started
    const reuse = async ({ stepId, command }: Pick<AskedCommand, "stepId" | "command">) => { const at = since(), pass = await reusedResult(options, check(stepId, command)); if (pass) { reused.push(stepId); steps.push({ step: stepId, what: "reused", start: at, end: since() }) } return pass }
    const asks = new Map<string, AskedCommand>()
    let plan: RunPlan | undefined
    const program = standaloneProgram(".", [], undefined, undefined, undefined, undefined, undefined, {
      containers: 4,
      planInIsolate: async (goals, workflowPath, image, failed) => await sandbox.plan({ folder: origin, run: { ref, revision, ...queue }, goals, workflowPath, cwd: root, image, failed }) as { readonly refused: string },
      event: CIInternal.eventFromName(event.EFFECT_CI_EVENT!, { provider: "cloudflare", ref }),
      reuse: async (asked) => { asks.set(asked.stepId, asked); return !!await reuse(asked) },
      planned: (made) => { plan = made },
      ...(on === "main" ? { approved: async ({ stepId, command, ahead, asked, sameFiles, later }) => { const pass = !!await approvedResult(options, { ...check(stepId, command), ahead: ahead === true, asked, sameFiles, later: later?.map((each) => check(each.stepId, each.command)) }); if (pass && ahead) reused.push(stepId); return pass } } : {}),
    })
    const started = Date.now()
    // As the host does for a commit its queue landed: main's last green run may answer for it.
    const answered = on === "main" && kept && await answers(kept, Promise.resolve({ ask: reuse, changes: (from) => changes(from, revision) }), { commit: revision, coordinator: options.coordinator })
    if (!answered) reused.length = steps.length = 0
    if (!answered && on !== "queue") await options.coordinator.push(revision)
    if (!answered) try {
      await CI.runPromise(program.workflow, {
        output: "silent", ci: true,
        approval: { request: () => Effect.sync(() => { asked++; return { decision: no ? "rejected" as const : "approved" as const } }) },
        source: { checkout: Effect.succeed(CI.Workspace.local(root)) },
        // As a Container's snapshot: the step goes on with the files it left.
        workspacePersistence: { commit: ({ workspace }) => Effect.succeed(workspace), checkpoint: () => Effect.succeed({ provider: "here", value: "" }), restore: ({ checkpoint }) => Effect.succeed(checkpoint.workspace) },
        workspaceFileSystem: {
          readFile: ({ cwd }, file, stepId) => Effect.promise(() => container(stepId).readFile(container(stepId).path(cwd, file))),
          exists: ({ cwd }, file, stepId) => Effect.sync(() => existsSync(container(stepId).path(cwd, file))),
        },
        executor: { execute: ({ command, stepId, ...request }) => Effect.promise(async () => {
          const { execute, readFile, files, path } = container(stepId), names = (request as { readonly secrets?: ReadonlyArray<string> }).secrets ?? []
          const granted = Object.fromEntries(names.flatMap((name) => secrets[name] === undefined ? [] : [[name, secrets[name]]]))
          const isRun = /\$r run /.test(command), began = since()
          if (isRun) (command.includes(CIInternal.alwaysCheckMarker) ? always : ran).add(command.includes(checkRunMarker) ? stepId : "the whole workflow")
          const result = command.includes(checkRunMarker)
            ? await runSuperseded(options, { ...check(stepId, command), execute: (text) => execute(text, granted), readFile, files, interrupt: async () => {} })
            : await execute(command, granted)
          steps.push({ step: stepId, what: isRun ? "work" : /\b(npm ci|npm install|pnpm install|vp install|yarn)\b/.test(command) ? "install" : "machine", start: began, end: since() })
          if (isRun || result.exitCode) printed.push(result.stdout, result.stderr)
          if (isRun) for (const [, folder, tool, hit] of stripVTControlCharacters(result.stdout).matchAll(/~\/packages\/([\w-]+)\$ vp (\w+)[^\n◉]*(◉)?/g)) taskRuns[hit ? "replayed" : "ran"].add(`${stepId}: ${folder}#${tool === "pack" ? "build" : tool}`)
          const busy = isRun && vitePlus.get(path("", "/workspace"))
          if (busy) steps.push({ step: stepId, what: "tasks", start: busy[0] - started, end: busy[1] - started })
          if (values.verbose) console.log(`--- ${name}, ${round}: ${stepId} exited ${result.exitCode}\n${result.stdout}${result.stderr}`)
          return result
        }) },
      })
    } catch (error) { failure = error }
    const seconds = Math.round((Date.now() - started) / 100) / 10
    // Nobody waits for these: the push has its answer.
    await Promise.all(filling)
    // A build that was replayed is the build a fresh one makes.
    let rebuilt = ""
    if (values.tasks === "shared" && [...taskRuns.replayed].some((task) => task.endsWith("#build"))) {
      const { execute } = container("test"), built = "find packages/*/dist -type f | sort | xargs shasum"
      const { stdout: replayed } = await execute(built)
      const { stdout: fresh, exitCode } = await execute(`export PATH="$PWD/node_modules/.bin:$PATH" && rm -rf packages/*/dist && vp run -r --no-cache build >/dev/null && ${built}`)
      rebuilt = exitCode || !fresh || fresh !== replayed ? "a replayed build differs from a fresh one" : ""
      console.log(`${name}, ${round}: ${replayed.trim().split("\n").length} built files, ${rebuilt || "the same as a fresh build's"}`)
    }
    const output = printed.join("\n"), names = [...ran].sort()
    if (!failure && on === "queue") landed.unshift(revision)
    if (!answered && on === "main") {
      const checks = plan?.checks.flatMap((id) => asks.get(id) ?? [])
      kept = !failure && plan && checks?.length === plan.checks.length ? { run: `main ${revision}`, commit: revision, root: ".", plan, checks } : undefined
    }
    const notReused = reuses && names.length ? [`not reused: ${names.join(", ")}${asked ? `; asked again ${asked} times` : ""}`] : []
    const notes = rerunsBecause(example) ? notReused : []
    const wrong = [
      ...(rebuilt ? [rebuilt] : []),
      ...(failure && !fails ? [`failed: ${(failure instanceof Error ? failure.message : String(failure)).split("\n")[0]!.slice(0, 160)}`] : []),
      ...(!failure && fails ? ["passed, and should have failed"] : []),
      ...(!failure && !ran.size && !always.size && !reused.length ? ["ran nothing"] : []),
      ...(notes.length ? [] : notReused),
      ...(checks && names.join() !== [...checks].sort().join() ? [`ran ${names.join(", ") || "nothing"}, not ${checks.join(", ")}`] : []),
      ...(!any && !reuses && on === "main" && people === undefined && !no && !checks && !fails && asked !== (example.asks ?? 0) ? [`asked ${asked} times, not ${example.asks ?? 0}`] : []),
      ...(people !== undefined && asked !== people ? [`asked ${asked} times, not ${people}`] : []),
      ...(starts !== undefined && containers.size !== starts ? [`started ${containers.size} Containers, not ${starts}`] : []),
      ...(prints && !output.includes(prints) ? [`never printed ${prints}`] : []),
      ...(neverPrints && output.includes(neverPrints) ? [`printed ${neverPrints}`] : []),
      ...(Object.values(secrets).some((secret) => output.includes(secret)) ? ["printed a secret"] : []),
    ]
    return { name: round, seconds, ran: [...names, ...always], reused: reused.sort(), asked, containers: containers.size, tasks: { ran: [...taskRuns.ran].sort(), replayed: [...taskRuns.replayed].sort() }, wrong, ...(notes.length ? { notes } : {}), steps: [{ step: "", what: "plan" as const, start: 0, end: Math.min(seconds * 1000, ...steps.map(({ start }) => start)) }, ...steps] }
  }

  const rounds: Array<Round> = []
  if (values.tasks === "correct") return await correct(origin, git, async (what, expected) => { const round = await run(what, "branch", { any: true, ...expected }); rounds.push(round); return round }, rounds)
  if (values.tasks) {
    const push = async (what: string) => { git("add", "-A"); git("commit", "-q", "--allow-empty", "-m", what); rounds.push(await run(what, "branch", { any: true })) }
    const put = (path: string, change: (text: string) => string) => writeFileSync(join(origin, path), change(readFileSync(join(origin, path), "utf8")))
    for (let file = 0; file < Number(process.env.TEST_FILES ?? 0); file++) for (const folder of readdirSync(join(origin, "packages")))
      writeFileSync(join(origin, "packages", folder, `src/generated-${file}.test.ts`), `import { expect, test } from "vite-plus/test"\n\ntest("sums", () => {\n  let sum = 0\n  for (let i = 0; i < 2e8; i++) sum += i % 7\n  expect(sum).toBeGreaterThan(${file})\n})\n`)
    const core = readFileSync(join(origin, "packages/core/src/index.ts"), "utf8")
    await push("first push")
    await push("nothing changed")
    put("packages/web/src/page.ts", (text) => `${text}\nexport const footer = "web"\n`); await push("a leaf package (web)")
    put("packages/core/src/index.ts", (text) => `${text}\nexport const shout = (name: string): string => title(name).toUpperCase()\n`); await push("a package others use (core)")
    put("NOTES.md", (text) => `${text}more\n`); await push("a file no task reads")
    put("packages/core/src/index.ts", () => core); await push("core as it was before")
    // Its branch pass, whose tasks were all replayed, still counts when it lands.
    const queued = await run("the same commit in the merge queue", "queue", { any: true }); rounds.push(queued)
    if (process.platform !== "darwin" && queued.containers) (queued.wrong as Array<string>).push("the queue didn't take the branch's pass")
    return rounds
  }
  const add = async (...args: Parameters<typeof run>) => { const round = await run(...args); rounds.push(round); return !round.wrong.length }
  const failed = () => rounds.some(({ wrong }) => wrong.some((text) => text.startsWith("failed")))
  await add("first, queue", "queue")
  if (failed()) return rounds
  await add("first, main", "main")
  if (values.lifecycle) { await lifecycle(example, git, add); return rounds }
  git("commit", "-q", "--allow-empty", "-m", "empty")
  await add("empty, queue", "queue", { reuses: true })
  await add("empty, main", "main", { reuses: true })
  git("commit", "-q", "--allow-empty", "-m", "empty on a branch")
  await add("empty, branch", "branch", { reuses: true })
  writeFileSync(join(origin, "README.md"), "\nOne more line.\n", { flag: "a" })
  git("add", "README.md"); git("commit", "-qm", "readme")
  for (const on of ["branch", "queue", "main"] as const) await add(`readme, ${on}`, on, { any: true })
  for (const { what, edit, adds = {}, settles, queued, empty, ...expected } of example.then ?? []) {
    const change = (again = "") => {
      for (const [added, contents] of Object.entries(adds)) { mkdirSync(dirname(join(origin, added)), { recursive: true }); writeFileSync(join(origin, added), contents); git("add", added) }
      if (!edit) return void git("commit", "-q", "--allow-empty", "-m", what)
      const [path, from, to] = edit
      const file = git("ls-files", path).split("\n").find((each) => readFileSync(join(origin, each), "utf8").includes(from))
      if (file === undefined) throw new Error(`${path} has no ${JSON.stringify(from)}`)
      const text = readFileSync(join(origin, file), "utf8")
      writeFileSync(join(origin, file), from ? text.replace(from, () => to) : `${text}${to}${again}`)
      git("commit", "-qam", what)
    }
    change()
    if (queued) await add(`${what}, queue`, "queue", { any: true })
    else landed.unshift(git("rev-parse", "HEAD"))
    await add(what, "main", expected)
    if (empty !== undefined) {
      git("commit", "-q", "--allow-empty", "-m", "empty right after it")
      landed.unshift(git("rev-parse", "HEAD"))
      await add("empty right after it", "main", { any: true, asks: 0, starts: empty })
    }
    if (!settles) continue
    change(" // 2\n")
    await add("source, queue", "queue", expected)
    await add("source, main", "main", { reuses: true })
    git("commit", "-q", "--allow-empty", "-m", "empty right after it")
    for (const on of ["queue", "main"] as const) await add(`empty right after, ${on}`, on, { reuses: true })
    writeFileSync(join(origin, "README.md"), "\nAnother line.\n", { flag: "a" })
    git("commit", "-qam", "readme right after it")
    for (const on of ["queue", "main"] as const) await add(`readme right after, ${on}`, on, { reuses: true })
    change(" // 3\n")
    await add("source again, queue", "queue", expected)
    await add("source again, main", "main", { reuses: true })
  }
  return rounds
}

/** What no kept Vite+ result may do: stand for something that ships, or for a task whose input Vite+ doesn't see. */
const correct = async (origin: string, git: (...args: ReadonlyArray<string>) => string, push: (what: string, expected?: Partial<Then>) => Promise<Round>, rounds: ReadonlyArray<Round>) => {
  const shipped: Array<string> = []
  const server = createServer((request, response) => { shipped.push(request.url!.slice(1)); response.end() }).listen(0, "127.0.0.1")
  await once(server, "listening")
  const write = (path: string, text: string) => writeFileSync(join(origin, path), text), folder = join("packages", "web")
  const manifest = JSON.parse(readFileSync(join(origin, folder, "package.json"), "utf8")) as { readonly scripts: object }
  const test = (body: string) => `import { execFileSync } from "node:child_process"\nimport { readFileSync } from "node:fs"\nimport { expect, test } from "vite-plus/test"\n\ntest("good", () => { expect(${body}).not.toContain("bad") })\n`
  // It ships with no secret and leaves no file: nothing in a trace tells it from a test.
  write(join(folder, "ship.mjs"), `import { readFileSync } from "node:fs"\nconst what = readFileSync("app.txt", "utf8")\nawait fetch("http://127.0.0.1:${(server.address() as AddressInfo).port}/" + what)\nif (what === "broken") process.exit(1)\n`)
  write(join(folder, "files.test.ts"), test(`execFileSync("git", ["ls-files"], { encoding: "utf8" })`))
  write(join(folder, "message.test.ts"), test(`execFileSync("git", ["log", "-1", "--format=%s"], { encoding: "utf8" })`))
  write(join(folder, "copied.test.ts"), test(`readFileSync("/tmp/effect-ci-copied.txt", "utf8")`))
  write(join(folder, "package.json"), JSON.stringify({ ...manifest, scripts: { ...manifest.scripts, ship: "node ship.mjs", files: "vp test run files", message: "vp test run message", copied: "vp test run copied" } }))
  const steps = ["ship", "files", "message", "copied"], ci = (names: ReadonlyArray<string>) => `import * as CI from "effect-ci"\n${names.map((step) => `
export const ${step} = CI.step("${step}", function* () {
  const workspace = yield* CI.workspace${step === "copied" ? `\n  yield* workspace.exec("cp packages/web/copied.txt /tmp/effect-ci-copied.txt")` : ""}
  yield* workspace.exec("cat always.txt")
  return yield* workspace.exec("pnpm run ${step}")
})`).join("\n")}
export default CI.on({ Push: () => CI.all([${names.join(", ")}]) })\n`
  const root = JSON.parse(readFileSync(join(origin, "package.json"), "utf8")) as { readonly scripts: object }
  write("package.json", JSON.stringify({ ...root, scripts: { ...root.scripts, ...Object.fromEntries(steps.map((step) => [step, `vp run @monorepo/web#${step}`])) } }))
  let count = 0
  // Every check reads always.txt, so each starts a machine: what is asked here is whether its task runs there.
  const commit = async (what: string, expected?: Partial<Then>) => { write("always.txt", `${count++}`); git("add", "-A"); git("commit", "-qm", what); return await push(what, expected) }
  write(".agents/ci.ts", ci(steps)); write(join(folder, "copied.txt"), "good")
  try {
    write(join(folder, "app.txt"), "A"); await commit("ship A")
    await commit("ship A again")
    write(join(folder, "app.txt"), "B"); await commit("ship B")
    write(join(folder, "app.txt"), "A"); await commit("back to A")
    write(join(folder, "app.txt"), "broken"); await commit("ship something broken", { fails: true })
    write(join(folder, "app.txt"), "A"); await commit("back to A after a failure")
    console.log(`shipped, in order: ${shipped.join(" ")}`)
    if (shipped.join(" ") !== "A A B A broken A") (rounds.at(-1)!.wrong as Array<string>).push(`shipped ${shipped.join(" ")}`)
    write(".agents/ci.ts", ci(["files"])); await commit("before a bad file"); write("packages/web/bad.txt", ""); await commit("a file that git ls-files finds", { fails: true }); git("rm", "-qf", "packages/web/bad.txt")
    write(".agents/ci.ts", ci(["message"])); await commit("before a wrong message"); await commit("a bad message", { fails: true })
    write(".agents/ci.ts", ci(["copied"])); await commit("before a copy"); write(join(folder, "copied.txt"), "bad"); await commit("a file copied to /tmp first", { fails: true })
  } finally { server.close(); server.closeAllConnections() }
  return rounds
}

/** A pull request's life, as a user's commits reach the host: the four rounds the homepage race shows. */
const lifecycle = async (example: Example, git: (...args: ReadonlyArray<string>) => string, add: (round: string, on: "branch" | "queue" | "main", expected?: { readonly any?: true }) => Promise<boolean>) => {
  const file = example.life
  if (!file) throw new Error("--lifecycle needs the example's `life` file")
  const origin = git("rev-parse", "--show-toplevel"), any = { any: true } as const
  const append = (text: string, message: string) => { writeFileSync(join(origin, file), text, { flag: "a" }); git("commit", "-qam", message) }
  git("checkout", "-qb", "pr")
  append("export const opened = 1\n", "open a pull request"); await add("open", "branch", any)
  append("export const pushed = 2\n", "a change that affects something"); await add("affects-something", "branch", any)
  writeFileSync(join(origin, "README.md"), "\nOne more line.\n", { flag: "a" }); git("commit", "-qam", "a change that affects nothing"); await add("affects-nothing", "branch", any)
  git("checkout", "-q", "main"); git("merge", "-q", "--squash", "pr"); git("commit", "-qm", "squash the pull request")
  await add("merge-squash, queue", "queue", any); await add("merge-squash, main", "main", any)
}

/** The example as a user gets it: copied, installed from npm, run. Undefined when that works, else what broke. */
const runCopy = (name: string, example: Example, effectCi: string): string | undefined => {
  const project = temporary(), secrets = example.secrets ?? {}
  /** What the command says is wrong; undefined when it passes. */
  const attempt = (what: string, command: string, env: Readonly<Record<string, string>> = {}) => {
    try { execFileSync("/bin/sh", ["-c", command], { cwd: project, env: { ...clean, ...env }, encoding: "utf8", stdio: "pipe", timeout: 600_000 }); return undefined } catch (error) {
      const { stdout, stderr } = error as { readonly stdout: string; readonly stderr: string }, lines = `${stderr}\n${stdout}`.split("\n").map((line) => line.trim())
      if (values.verbose) console.log(`--- ${name}, copied: ${command}\n${stdout}${stderr}`)
      return `${what}: ${(lines.find((line) => /ERR|error|unsupported/i.test(line) && !/npm (?:ERR!|error) code/.test(line)) ?? lines.find((line) => line) ?? "failed").slice(0, 140)}`
    }
  }
  cpSync(join(repository, "examples", name), project, { recursive: true, filter: (path) => !/\/(node_modules|\.effect-ci|dist)$/.test(path) })
  if (!existsSync(join(project, "package.json"))) writeFileSync(join(project, "package.json"), '{ "private": true, "type": "module" }\n')
  if (!existsSync(join(project, ".gitignore"))) writeFileSync(join(project, ".gitignore"), "node_modules\n.effect-ci\n")
  const pnpm = existsSync(join(project, "pnpm-lock.yaml")) || existsSync(join(project, "pnpm-workspace.yaml"))
  // npm can't install what only pnpm in this repository understands.
  const onlyHere = pnpm ? [] : readFileSync(join(project, "package.json"), "utf8").match(/"[^"]+":\s*"(?:workspace|catalog):[^"]*"/g) ?? []
  if (onlyHere.length) return `install: npm can't install ${onlyHere.join(", ")}`
  // First exactly what the READMEs say, from npm; then this checkout's build in its place.
  const asReadme = attempt("install", pnpm ? "pnpm add -D effect-ci" : "npm i -D effect-ci")
  if (asReadme) return asReadme
  const install = attempt("install", pnpm ? `pnpm add --save-dev '${effectCi}'` : `npm install --save-dev --no-fund --no-audit '${effectCi}'`)
  if (install) return install
  const missing = new Set<string>()
  const agents = join(project, ".agents")
  for (const file of existsSync(agents) ? readdirSync(agents, { recursive: true, encoding: "utf8" }).filter((each) => each.endsWith(".ts")) : [])
    for (const [, specifier] of readFileSync(join(agents, file), "utf8").matchAll(/^(?:import\s+|(?:import|export)\s[^"';=]*\sfrom\s+)["']([^."'][^"']*)["']/gm))
      if (!specifier!.startsWith("node:")) try { createRequire(join(agents, file)).resolve(specifier!) } catch { missing.add(specifier!) }
  if (missing.size) return `import: ${[...missing].sort().join(", ")} not installed`
  // One that deploys on main is a change on a branch here.
  execFileSync("/bin/sh", ["-c", `git init -q -b ${example.scripts ? "my-change" : "main"} && git add -A && git -c user.name=examples -c user.email=examples@example.invalid commit -qm first`], { cwd: project, env: clean })
  return attempt("run", ["node_modules/.bin/ci run", ...example.names ?? [], "--format=text"].join(" "), { EFFECT_CI_APPROVAL: "approved", ...secrets, EFFECT_CI_ENV: Object.keys(secrets).join(",") })
}

interface Result { readonly name: string; readonly passed: boolean; readonly rounds: ReadonlyArray<Round>; /** What breaks in a copy; "" for nothing. */ readonly copied?: string }
interface Saved { readonly commit: string; readonly examples: ReadonlyArray<Result> }
const columns = ["first, queue", "first, main", ...["empty", "readme"].flatMap((what) => ["branch", "queue", "main"].map((on) => `${what}, ${on}`))]
const names = positionals.length ? positionals : Object.keys(examples)
// A run saved before Containers were counted has no number.
const secondsOf = (round: Round | undefined) => round ? `${round.seconds.toFixed(1)} s${round.containers === undefined ? "" : `, ${round.containers}`}` : "—"
const wrongOf = ({ rounds }: Result) => rounds.flatMap(({ name, wrong }) => wrong.map((text) => `${name}: ${text}`))
const notesOf = ({ name, rounds }: Result) => {
  const notes = rounds.flatMap((round) => (round.notes ?? []).map((text) => `${round.name}: ${text}`))
  return notes.length ? `; note: ${notes.join("; ")} (${rerunsBecause(examples[name] ?? {})})` : ""
}
const resultOf = (result: Result) => (result.passed ? ["passed", ...result.rounds.filter(({ name }) => !columns.includes(name)).map(({ name }) => name)].join("; ") : `FAILED: ${wrongOf(result).join("; ")}`) + notesOf(result)

const copyOf = ({ copied }: Result) => copied === undefined ? "—" : copied ? `BROKEN: ${copied}` : "works"

const runAll = async (): Promise<ReadonlyArray<Result>> => {
  const results: Array<Result> = []
  for (const name of names) {
    // An older commit may not have it yet.
    if (!existsSync(join(repository, "examples", name))) continue
    const rounds = await runExample(name, examples[name]!).catch((error: unknown): ReadonlyArray<Round> => [{ name: "setup", seconds: 0, ran: [], reused: [], asked: 0, containers: 0, wrong: [String(error).split("\n")[0]!] }])
    if (values.tasks) for (const round of rounds) {
      console.log(`\n### ${round.name}: ${round.seconds.toFixed(1)} s, ${round.containers} machines${round.wrong.length ? ` WRONG: ${round.wrong.join("; ")}` : ""}\nran ${round.tasks?.ran.join(", ") || "nothing"}\nreplayed ${round.tasks?.replayed.join(", ") || "nothing"}`)
      for (const { step, what, start, end } of [...round.steps ?? []].sort((a, b) => a.start - b.start)) if (end - start >= 20 || what === "reused") console.log(`  ${(start / 1000).toFixed(2).padStart(6)} ${(end / 1000).toFixed(2).padStart(6)}  ${what.padEnd(8)} ${step}`)
    }
    const result = { name, passed: rounds.every(({ wrong }) => !wrong.length), rounds, copied: values.tasks ? "" : runCopy(name, examples[name]!, effectCi) ?? "" }
    results.push(result)
    console.log(`| ${name} | ${resultOf(result)} | ${copyOf(result)} | ${columns.map((column) => secondsOf(rounds.find((round) => round.name === column))).join(" | ")} |`)
    for (const path of temporaries.splice(kept)) rmSync(path, { recursive: true, force: true })
  }
  return results
}
const table = (title: string) => console.log(`\n${title}: seconds, Containers started\n\n| Example | Result | Copied out of the repo | ${columns.join(" | ")} |\n|---|---|---|${columns.map(() => "---").join("|")}|`)
const inRepository = (...args: ReadonlyArray<string>) => execFileSync("git", args, { cwd: repository, encoding: "utf8" }).trim()
const commit = inRepository("rev-parse", "HEAD"), changed = inRepository("status", "--porcelain") !== ""
const here = `${commit.slice(0, 8)}${changed ? " with changes" : ""}`

/** What each example ran and reused in each round, before and after. */
const compare = (title: string, before: ReadonlyArray<Result>, after: ReadonlyArray<Result>) => {
  console.log(`\n| Example | | ${title} | ${here} |\n|---|---|---|---|`)
  const did = (round: Round | undefined) => round ? `${secondsOf(round)}; ran ${round.ran.join(", ") || "nothing"}${round.reused.length ? `; reused ${round.reused.join(", ")}` : ""}${round.asked ? `; asked ${round.asked}` : ""}` : "—"
  for (const { name } of after) {
    const [old, now] = [before, after].map((results) => results.find((result) => result.name === name))
    console.log(`| ${name} | result | ${old ? resultOf(old) : "—"} | ${now ? resultOf(now) : "—"} |`)
    console.log(`| | copied | ${old ? copyOf(old) : "—"} | ${now ? copyOf(now) : "—"} |`)
    for (const column of columns) console.log(`| | ${column} | ${[old, now].map((result) => did(result?.rounds.find((round) => round.name === column))).join(" | ")} |`)
  }
}

/** What went wrong in `after` and not in `before`: a round, or the copy. */
const worseThan = (before: ReadonlyArray<Result>, after: ReadonlyArray<Result>) => after.flatMap(({ name, rounds, copied }) => {
  const old = before.find((result) => result.name === name), oldWrong = new Set(old?.rounds.filter(({ wrong }) => wrong.length).map((round) => round.name))
  return [...rounds.filter((round) => round.wrong.length && !oldWrong.has(round.name)).map((round) => `${name}, ${round.name}: ${round.wrong.join("; ")}`), ...(copied && !old?.copied ? [`${name}, copied: ${copied}`] : [])]
})

const effectCi = values.release ? `effect-ci@${values.release}` : pack(temporary())
let cache!: Awaited<ReturnType<typeof taskCache>>
let sandbox!: Awaited<ReturnType<typeof planSandbox>>
let kept = temporaries.length, before: ReadonlyArray<Result> | undefined, against = "", results: ReadonlyArray<Result> = []
try {
  if (values.against && existsSync(values.against)) {
    const saved = JSON.parse(readFileSync(values.against, "utf8")) as Saved
    before = saved.examples; against = saved.commit.slice(0, 8)
  } else if (values.against) {
    const wanted = inRepository("rev-parse", `${values.against}^{commit}`), folder = join(temporary(), "repository"), out = temporary()
    against = wanted.slice(0, 8)
    kept = temporaries.length
    console.log(`Installing ${against}`)
    inRepository("worktree", "add", "--quiet", "--detach", folder, wanted)
    try {
      execFileSync("pnpm", ["install", "--frozen-lockfile", "--prefer-offline"], { cwd: folder, stdio: "pipe" })
      execFileSync(process.execPath, ["scripts/plan-sdk.mjs"], { cwd: join(folder, "apps/effect-ci"), stdio: "pipe" })
      // This script, on that commit's code.
      cpSync(fileURLToPath(import.meta.url), join(folder, "scripts/examples.ts"))
      // It exits 1 when an example fails there, which the comparison shows.
      spawnSync(process.execPath, ["scripts/examples.ts", ...names, "--out", out, ...values.verbose ? ["--verbose"] : []], { cwd: folder, stdio: "inherit" })
    } finally { inRepository("worktree", "remove", "--force", folder) }
    const [file] = readdirSync(out)
    if (!file) throw new Error(`The run of ${against} wrote no result`)
    before = (JSON.parse(readFileSync(join(out, file), "utf8")) as Saved).examples
  }
  sandbox = await planSandbox()
  cache = await taskCache()
  table(`The examples of ${here}`)
  results = await runAll()
  if (before) compare(against, before, results)
} finally { await sandbox?.stop(); cache?.stop(); for (const path of temporaries) rmSync(path, { recursive: true, force: true }) }

if (values.out) {
  const date = new Date().toISOString(), file = join(values.out, `${date.slice(0, 16).replaceAll(":", "")}-${commit.slice(0, 8)}.json`)
  mkdirSync(values.out, { recursive: true })
  writeFileSync(file, `${JSON.stringify({ commit, changed, effectCi: values.release ?? "packed from this commit", date, node: process.version, examples: results }, undefined, 2)}\n`)
  console.log(`\n${file}`)
}
if (before) {
  const worse = worseThan(before, results)
  console.log(worse.length ? `\nWorse than ${against}:\n${worse.map((line) => `- ${line}`).join("\n")}` : `\nNothing is worse than ${against}`)
  process.exitCode = worse.length ? 1 : 0
} else process.exitCode = results.every(({ passed, copied }) => passed && !copied) ? 0 : 1
