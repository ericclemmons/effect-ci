// Without a ci.ts, a script that starts with others is a graph: `npm run build && cf deploy` runs the step `build`, then
// the rest, as npm would. Real package managers, the real tracer and the real Vite+ throughout.
import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import test from "node:test"
import { scriptChains } from "@effect-ci/ci/internal"
import { traceBinary } from "@effect-ci/ci/trace"
import { localRunEnv } from "../../ci/src/local-run-env.test-support.ts"

const bin = fileURLToPath(new URL("./effect-ci.ts", import.meta.url))
const vitePlus = realpathSync(fileURLToPath(new URL("../../../examples/vite-plus-cache/app/node_modules/vite-plus", import.meta.url)))
const { VP_REMOTE_CACHE: _remote, VP_REMOTE_CACHE_URL: _remoteUrl, CI: _ci, ...env } = localRunEnv()

const chain = (scripts: Record<string, string>, name = "deploy", asked = [name], tasks = {}) => {
  const found = scriptChains(scripts, tasks, asked)[name]
  return found && [...found.first, found.rest]
}

test("only what is certain is split off a script", () => {
  const others = { build: "tsc", test: "node --test", lint: "oxlint" }
  const of = (deploy: string, asked?: string[]) => chain({ ...others, deploy }, "deploy", asked)
  assert.deepEqual(of("npm run build && cf deploy"), ["build", "cf deploy"])
  assert.deepEqual(of("pnpm run build && pnpm run test && cf deploy --env 'a && b' && echo done"), ["build", "test", "cf deploy --env 'a && b' && echo done"])
  assert.deepEqual(of("npm run lint && npm run test"), ["lint", "test", ""])
  for (const whole of [
    "cf deploy", "cf deploy && npm run build",
    "npm run build; cf deploy", "npm run build || cf deploy", "npm run build && cf deploy || echo failed", "npm run build && cf deploy; echo done",
    "npm run build | tee log && cf deploy", "npm run build & cf deploy", "(npm run build && cf deploy)", "npm run build > log && cf deploy",
    "npm run build -- --watch=false && cf deploy", "NODE_ENV=production npm run build && cf deploy", "npm run -s build && cf deploy",
    "npm run $STEP && cf deploy", "npm run missing && cf deploy", "cd app && npm run build && cf deploy", "yarn run build && cf deploy", "npm run deploy && cf deploy",
  ]) assert.equal(of(whole), undefined, whole)
  assert.deepEqual(of("npm run build && pnpm run test && cf deploy"), ["build", "pnpm run test && cf deploy"], "another manager")
  assert.equal(chain({ ...others, predeploy: "echo", deploy: "npm run build && cf deploy" }), undefined)
  assert.equal(chain({ build: "npm run deploy && tsc", deploy: "npm run build && cf deploy" }), undefined, "in a circle")
})

test("a script that must run after another one stays inside when something else runs it too", () => {
  const scripts = { clean: "rm -rf dist", build: "tsc", test: "npm run build && node --test", deploy: "npm run clean && npm run build && cf deploy", ship: "npm run clean && npm run test && cf deploy" }
  assert.deepEqual(chain(scripts), ["clean", "build", "cf deploy"])
  // The run's one `build` may be over before `clean` starts.
  assert.deepEqual(chain(scripts, "deploy", ["build", "deploy"]), ["clean", "npm run build && cf deploy"])
  assert.deepEqual(chain(scripts, "ship"), ["clean", "test", "cf deploy"])
  assert.deepEqual(chain(scripts, "ship", ["ship", "build"]), ["clean", "npm run test && cf deploy"])
  assert.deepEqual(chain(scripts, "ship", ["ship", "docs"], { docs: ["build"] }), ["clean", "npm run test && cf deploy"])
  assert.deepEqual(chain({ build: "tsc", twice: "npm run build && npm run build && x" }, "twice"), ["build", "npm run build && x"])
})

const project = (manifest: object, files: Readonly<Record<string, string>> = {}) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "effect-ci-script-graph-")))
  const write = (path: string, text: string) => { mkdirSync(join(root, path, ".."), { recursive: true }); writeFileSync(join(root, path), text) }
  const scripts = (all: object) => write("package.json", JSON.stringify({ name: "app", version: "1.2.3", private: true, type: "module", ...manifest, scripts: all }))
  scripts((manifest as { scripts?: object }).scripts ?? {})
  write(".gitignore", "node_modules\n.effect-ci/\nout/\n")
  write("src.txt", "one\n")
  // Its output is the same for any text of the same length.
  write("build.mjs", `import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
mkdirSync("out", { recursive: true })
writeFileSync("out/length.txt", String(readFileSync("src.txt", "utf8").length))
console.log("built")\n`)
  write("deploy.mjs", `import { readFileSync } from "node:fs"\nconsole.log("deployed", readFileSync("out/length.txt", "utf8"))\n`)
  for (const [path, text] of Object.entries(files)) write(path, text)
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.email=ci@example.com", "-c", "user.name=CI", ...args], { cwd: root })
  git("init", "-q", "-b", "main"); git("add", "-A"); git("commit", "-qm", "one")
  return {
    root, write, scripts,
    ci: (...args: ReadonlyArray<string>) => {
      const { status, stdout, stderr } = spawnSync(process.execPath, [bin, ...args, "--format=text"], { cwd: root, encoding: "utf8", timeout: 120_000,
        env: { ...env, AI_AGENT: "", CLAUDECODE: "", EFFECT_CI_REMOTE_URL: "", NO_COLOR: "1", EFFECT_CI_TRACED: "", FSPY: "" } })
      const output = stdout + stderr
      return { status, output, started: [...output.matchAll(/^▸ (\S+)/gm)].map(([, step]) => step) }
    },
    [Symbol.dispose]: () => rmSync(root, { recursive: true, force: true }),
  }
}
// Nothing to install, so npm runs its scripts.
const npm = { scripts: { build: "node build.mjs", deploy: "npm run build && node deploy.mjs" } }

test("a deploy script is a graph, and builds once", () => {
  using at = project(npm)
  assert.match(at.ci("plan", "deploy").output, /○ deploy depends on build, install\n\s+\$ node deploy\.mjs/)
  const { status, output, started } = at.ci("run", "build", "deploy", "--force")
  assert.equal(status, 0, output)
  assert.deepEqual(started.filter(step => step !== "install"), ["build", "deploy"])
  assert.equal(output.match(/built/g)?.length, 1, output)
  assert.match(output, /deployed 4/)
})

test("the rest is reused only when the whole script would do the same", { skip: !traceBinary() && "no effect-ci-trace for this platform" }, () => {
  using at = project(npm)
  assert.deepEqual(at.ci("run", "deploy").started, ["build", "deploy"])
  const same = at.ci("run", "deploy")
  assert.deepEqual(same.started, [], same.output)
  // What the build makes stays the same, but the script would have deployed again.
  at.write("src.txt", "two\n")
  const changed = at.ci("run", "deploy")
  assert.deepEqual(changed.started, ["build", "deploy"], changed.output)
  assert.deepEqual(at.ci("run", "deploy").started, [])
  // The build ran on its own before.
  at.write("src.txt", "six\n")
  assert.deepEqual(at.ci("run", "build").started, ["build"])
  const later = at.ci("run", "deploy")
  assert.deepEqual(later.started, ["deploy"], later.output)
  at.scripts({ ...npm.scripts, deploy: "npm run build && node deploy.mjs && echo more" })
  assert.match(at.ci("run", "deploy").output, /more/)
})

for (const clean of ["rm -rf out", "node clean.mjs"]) test(`a script that cleans up first is reused when nothing changed: ${clean}`, { skip: !traceBinary() && "no effect-ci-trace for this platform" }, () => {
  using at = project({ scripts: { clean, compile: "node build.mjs", build: "npm run clean && npm run compile", bundle: "npm run clean && node build.mjs", deploy: "npm run clean && npm run compile && node deploy.mjs" } },
    { "clean.mjs": `import { rmSync } from "node:fs"\nrmSync("out", { recursive: true, force: true })\n` })
  for (const [name, parts] of [["bundle", ["clean", "bundle"]], ["deploy", ["clean", "compile", "deploy"]], ["build", ["clean", "compile"]]] as const) {
    rmSync(join(at.root, "out"), { recursive: true, force: true })
    rmSync(join(at.root, ".effect-ci"), { recursive: true, force: true })
    assert.deepEqual(at.ci("run", name).started, parts)
    const again = at.ci("run", name)
    assert.deepEqual(again.started, [], again.output)
    assert.match(again.output, new RegExp(`⚡ ${name} +reused`))
    // What it made comes back.
    rmSync(join(at.root, "out"), { recursive: true })
    assert.deepEqual(at.ci("run", name).started, [], name)
    assert.equal(readFileSync(join(at.root, "out/length.txt"), "utf8"), "4")
    at.write("src.txt", "longer\n")
    const changed = at.ci("run", name)
    assert.ok(changed.started.includes(parts.at(-1)!), changed.output)
    assert.equal(readFileSync(join(at.root, "out/length.txt"), "utf8"), "7")
    at.write("src.txt", "one\n")
  }
})

test("a host's check runs the same graph, inside the host's own trace", { skip: !traceBinary() && "no effect-ci-trace for this platform" }, () => {
  using at = project(npm)
  const trace = join(at.root, "../", `${at.root.split("/").at(-1)}.json`)
  try {
    const { status, stdout, stderr } = spawnSync(traceBinary()!, [trace, process.execPath, fileURLToPath(new URL("./hosted.ts", import.meta.url)), "run", "deploy", "--format=text"], { cwd: at.root, encoding: "utf8", timeout: 120_000,
      env: { ...env, AI_AGENT: "", CLAUDECODE: "", EFFECT_CI_REMOTE_URL: "", NO_COLOR: "1", EFFECT_CI_TRACED: "1", EFFECT_CI_NO_LOCAL: "1", EFFECT_CI_HOST_WORKSPACE: "1" } })
    assert.equal(status, 0, stdout + stderr)
    assert.equal(stdout.match(/^.*\bbuilt$/gm)?.length, 1, stdout)
    assert.match(stdout, /deployed 4/)
    // The host compares what both read.
    const read = readFileSync(trace, "utf8")
    for (const file of ["src.txt", "out/length.txt"]) assert.ok(read.includes(join(at.root, file)), file)
  } finally { rmSync(trace, { force: true }) }
})

test("a failed first script stops the rest; the rest's exit code is the script's", () => {
  using at = project({ scripts: { bad: "exit 3", stopped: "npm run bad && node deploy.mjs", code: "npm run build && exit 7" } })
  const stopped = at.ci("run", "stopped")
  assert.notEqual(stopped.status, 0)
  assert.deepEqual(stopped.started, ["bad"], stopped.output)
  at.scripts({ ...npm.scripts, code: "npm run build && exit 7" })
  const code = at.ci("run", "code")
  assert.match(code.output, /Command failed \(7\)/)
})

for (const manager of ["npm", "pnpm"]) test(`the rest has the environment and folder ${manager} gives the script`, t => {
  if (spawnSync(manager, ["--version"], { cwd: tmpdir() }).status !== 0) return t.skip(`no ${manager}`)
  const show = `import { writeFileSync } from "node:fs"
writeFileSync(process.env.SHOW_IN + "/" + process.env.npm_lifecycle_event + ".json", JSON.stringify({ ...process.env, cwd: process.cwd() }))\n`
  using at = project({ config: { port: "8080" }, scripts: { build: "true", show: `${manager} run build && node show.mjs && ${manager} run inner`, inner: "node show.mjs" } },
    { "show.mjs": show, ...(manager === "pnpm" ? { "pnpm-lock.yaml": "lockfileVersion: '9.0'\nimporters:\n  .: {}\n" } : {}) })
  const seen = (run: (out: string) => { readonly status: number | null; readonly stdout?: string; readonly stderr?: string }) => {
    const out = mkdtempSync(join(tmpdir(), "effect-ci-shown-"))
    try {
      const { status, stdout, stderr } = run(out)
      assert.equal(status, 0, `${stdout}${stderr}`)
      return ["show", "inner"].map(name => JSON.parse(readFileSync(join(out, `${name}.json`), "utf8")) as Record<string, string>)
    } finally { rmSync(out, { recursive: true, force: true }) }
  }
  // One process starts both the same way, without the tracer: only how the script is started differs.
  const [chain] = Object.values(scriptChains(JSON.parse(readFileSync(join(at.root, "package.json"), "utf8")).scripts, {}, ["show"]))
  assert.deepEqual(chain?.first, ["build"])
  const start = (command: string) => (out: string) => spawnSync("sh", ["-c", command], { cwd: at.root, encoding: "utf8", env: { ...env, SHOW_IN: out } })
  const whole = seen(start(`${manager} run show`))
  let command = ""
  const rest = seen(out => {
    const result = spawnSync(process.execPath, [bin, "run", "show", "--format=text", "--force"], { cwd: at.root, encoding: "utf8", env: { ...env, AI_AGENT: "", CLAUDECODE: "", SHOW_IN: out } })
    command = result.stdout
    return result
  })
  assert.match(command, /▸ build/)
  // What ci itself, its tracer and the shell between them set for any command, split or not.
  const own = seen(out => {
    at.scripts({ show: `true && node show.mjs && ${manager} run inner`, inner: "node show.mjs" })
    return spawnSync(process.execPath, [bin, "run", "show", "--format=text", "--force"], { cwd: at.root, encoding: "utf8", env: { ...env, AI_AGENT: "", CLAUDECODE: "", SHOW_IN: out } })
  })
  for (const [at, name] of ["show", "inner"].entries()) {
    const text = (all: Record<string, string>) => Object.fromEntries(Object.entries(all).filter(([key]) => !["npm_lifecycle_script", "SHOW_IN"].includes(key) && !/FSPY|DYLD|LD_PRELOAD/.test(key)))
    assert.deepEqual(text(rest[at]!), text(own[at]!), name)
    for (const key of ["cwd", "npm_lifecycle_event", "npm_lifecycle_script", "npm_command", "npm_package_version", "npm_config_script_shell"]) assert.equal(rest[at]![key], whole[at]![key], `${name}: ${key}`)
  }
})

test("a Vite+ task runs what it depends on as steps, once each", { skip: !traceBinary() && "no effect-ci-trace for this platform" }, () => {
  using at = project({ devDependencies: { "vite-plus": `link:${vitePlus}` } }, { "vite.config.ts": `export default { run: { tasks: {
    build: { command: "node build.mjs" }, check: { command: "node -e 0" }, deploy: { command: "echo cf deploy", dependsOn: ["build", "check"] },
  } } }\n` })
  execFileSync("pnpm", ["install", "--offline"], { cwd: at.root, stdio: "ignore" })
  const first = at.ci("run", "deploy", "build")
  assert.equal(first.status, 0, first.output)
  assert.deepEqual(first.started.filter(step => step !== "install").sort(), ["build", "check", "deploy"])
  assert.equal(first.output.match(/built/g)?.length, 1, first.output)
  // `deploy` itself ran, so it isn't "reused".
  const again = at.ci("run", "deploy").output
  assert.match(again, /⚡ build +reused/)
  assert.match(again, /cf deploy[^]*^  deploy +\d/m)
  assert.doesNotMatch(again, /⚡ deploy/)
})
