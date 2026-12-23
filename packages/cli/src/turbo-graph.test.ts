// A Turborepo without a ci.ts: Turborepo's own plan is ours, and one `turbo run` does the work. examples/turbo-ci, with
// the Turborepo it names, installed from npm.
import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import test from "node:test"
import { turboGoals } from "@effect-ci/ci/internal"
import { localRunEnv } from "../../ci/src/local-run-env.test-support.ts"
import { insideSpans } from "../../cloudflare/src/setup-times.ts"
import { readTurboPlan, turboLines, turboRunsFor } from "../../ci/src/turbo-graph.ts"

const bin = fileURLToPath(new URL("./effect-ci.ts", import.meta.url)), example = fileURLToPath(new URL("../../../examples/turbo-ci/", import.meta.url))

test("a name in turbo.json is Turborepo's, unless the root script does something else", () => {
  const config = `{
  // A comment, and "tasks" twice.
  "tasks": { "build": { "outputs": ["dist//**"], }, "test": {}, "lint": {}, /* one package's */ "web#deploy": {}, },
}`
  const of = (scripts: Record<string, string>, single = false) => turboGoals(config, scripts, single)
  const all = { build: [["build"]], test: [["test"]], lint: [["lint"]] }
  assert.deepEqual(of({}), all)
  assert.deepEqual(of({ build: "turbo run build", test: "turbo test" }), all)
  assert.deepEqual(of({ check: "turbo run lint test", dev: "turbo watch build", ship: "turbo run build && cf deploy" }), { ...all, check: [["lint", "test"]] })
  // Scripts of nothing but Turborepo runs are those, in their order.
  const own = { lint: "turbo run lint", test: "turbo run test", build: "turbo run build" }
  assert.deepEqual(of({ ...own, ci: "npm run lint && pnpm run test && turbo run build web#deploy", all: "npm run ci" }), { ...all, ci: [["lint"], ["test"], ["build", "web#deploy"]], all: [["lint"], ["test"], ["build", "web#deploy"]] })
  for (const ci of ["npm run lint && eslint .", "npm run lint; npm run test", "npm run lint & npm run test", "npm run lint -- --force && npm run test", "npm run lint && npm run ci", "npm run lint && npm run no"])
    assert.equal(of({ ...own, ci }).ci, undefined, ci)
  for (const lint of ["eslint .", "turbo run lint --filter=web", "FIX=1 turbo run lint", "turbo run $TASKS"]) assert.equal(of({ lint }).lint, undefined, lint)
  assert.equal(of({ build: "turbo run build", prebuild: "echo" }).build, undefined)
  // There the scripts are the tasks.
  assert.deepEqual(of({ build: "tsc", deploy: "cf deploy" }, true), all)
})

test("several names are as few `turbo run`s as their scripts' order allows", () => {
  const goals = { lint: [["lint"]], test: [["test"]], build: [["build"]], ci: [["lint"], ["test"]], ship: [["build"], ["lint"]] }
  const of = (...asked: string[]) => turboRunsFor(goals, asked)
  assert.deepEqual(of("lint", "test", "build"), [["lint", "test", "build"]])
  assert.deepEqual(of("ci", "build"), [["lint", "build"], ["test"]])
  assert.deepEqual(of("test", "ci"), [["lint"], ["test"]])
  assert.deepEqual(of("ci", "ship"), [["lint", "build"], ["test", "lint"]])
  assert.deepEqual(of(), [])
})

test("a package without the script isn't a step, and what waits for it waits for what it needs", () => {
  const task = (taskId: string, command: string, dependencies: string[], cache = true) => ({ taskId, command, dependencies, directory: "", resolvedTaskDefinition: { cache }, more: 1 })
  const plan = readTurboPlan(`a warning\n${JSON.stringify({ tasks: [task("a#build", "tsc", [], false), task("b#build", "<NONEXISTENT>", ["a#build"]), task("c#build", "tsc", ["b#build", "a#build"])] })}`)
  assert.deepEqual(plan.map(({ id, dependencies, always }) => [id, dependencies, always]), [["a#build", [], true], ["c#build", ["a#build"], false]])
  assert.throws(() => readTurboPlan(JSON.stringify({ tasks: [{ taskId: "a#build" }] })), /doesn't say a task's "command"/)
})

test("Turborepo's lines belong to their task, whatever they say", () => {
  const seen: string[] = []
  const lines = turboLines(["@shop/web#build", "web#build"], { started: id => seen.push(`start ${id}`), line: (id, text) => seen.push(`${id}|${text}`) })
  lines.text("\x1b[35m@shop/web:build: \x1b[0mcache miss, exec"); lines.text("uting 12\n@shop/web:build: web:build: x\nweb:build: cache hit, replaying logs 1\nweb:build: cache miss, says its script\nhttp://x: no\n")
  assert.equal(lines.rest(), "http://x: no")
  assert.deepEqual(seen, ["start @shop/web#build", "@shop/web#build|web:build: x", "web#build|cache miss, says its script"])
})

const project = () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "effect-ci-turbo-")))
  // Its empty ci.ts only keeps this repository's own from being found.
  cpSync(example, root, { recursive: true, filter: path => !/\/(node_modules|dist|\.turbo|\.effect-ci|\.agents)$/.test(path) })
  for (const args of [["init", "-q", "-b", "main"], ["add", "-A"], ["-c", "user.name=CI", "-c", "user.email=ci@example.com", "commit", "-qm", "one"]]) execFileSync("git", args, { cwd: root })
  const edit = (path: string, change: (text: string) => string) => writeFileSync(join(root, path), change(readFileSync(join(root, path), "utf8")))
  return {
    root, edit,
    ci: (...args: ReadonlyArray<string>) => {
      const { status, stdout, stderr } = spawnSync(process.execPath, [bin, ...args, "--format=text"], { cwd: root, encoding: "utf8", timeout: 300_000,
        env: { ...localRunEnv(), AI_AGENT: "", CLAUDECODE: "", EFFECT_CI_REMOTE_URL: "", NO_COLOR: "1" } })
      const output = (stdout + stderr).replaceAll("@turbo-ci/", "")
      const steps = (mark: string) => [...new Set([...output.matchAll(new RegExp(`^${mark} (\\S+#\\S+)`, "gm"))].map(([, step]) => step))].sort()
      return { status, output, started: steps("▸"), passed: steps("✓"), reused: steps("⚡"), failed: steps("×") }
    },
    [Symbol.dispose]: () => rmSync(root, { recursive: true, force: true }),
  }
}
const all = ["admin#build", "admin#lint", "core#build", "core#lint", "core#test", "web#build", "web#lint", "web#test"]

test("examples/turbo-ci: Turborepo's plan is the plan, and one run does it", () => {
  using at = project()
  const early = at.ci("plan", "build")
  assert.equal(early.status, 0, early.output)
  assert.match(early.output, /○ turbo run build depends on install\n  \$ turbo run build\n/)
  assert.match(early.output, /Turborepo isn't installed here, so its tasks aren't in this plan/)
  assert.match(at.ci("list").output, /ci run build\n +ci run deploy\n +ci run lint\n +ci run test/)
  assert.match(at.ci("run").output, /Choose a step/)

  // It installs first, so a run needs nothing done before it.
  const first = at.ci("run", "lint", "test", "build")
  assert.equal(first.status, 0, first.output)
  assert.deepEqual([first.started, first.passed, first.reused], [all, all, []], first.output)
  // Its own test's name: how npm shows a script's command differs by version.
  assert.match(first.output, / core#test   │ .*the inventory is worth its stock/)
  assert.match(first.output, /✓ passed in .* ran 9\n/)
  assert.deepEqual(existsSync(join(at.root, ".turbo/runs")) ? readdirSync(join(at.root, ".turbo/runs")) : [], [], "its summary isn't left there")

  const plan = at.ci("plan", "lint", "test", "build").output
  assert.match(plan, /○ core#build depends on install\n  \$ tsc -p tsconfig\.json\n/)
  assert.match(plan, /○ core#test depends on core#build\n/)
  assert.match(plan, /○ web#build depends on core#build\n/)
  assert.match(plan, /○ web#lint depends on install\n  \$ oxlint src\n/)
  assert.match(plan, /○ web#test depends on web#build\n/)
  assert.doesNotMatch(plan, /admin#test|cwd/)

  const again = at.ci("run", "lint", "test", "build")
  assert.deepEqual([again.started, again.reused], [[], all], again.output)
  // Only what was asked for, and what that needs.
  assert.deepEqual(at.ci("run", "lint").reused, ["admin#lint", "core#lint", "web#lint"])
  assert.deepEqual(at.ci("run", "lint", "--force").passed, ["admin#lint", "core#lint", "web#lint"])

  // What doesn't need the failed test still ends, and nothing but that test is a failure.
  at.edit("packages/core/test/core.test.mjs", text => text.replace("$24.00", "$25.00"))
  const failed = at.ci("run", "lint", "test", "build")
  assert.equal(failed.status, 1, failed.output)
  assert.deepEqual([failed.failed, failed.passed], [["core#test"], ["admin#build", "core#build", "core#lint", "web#build", "web#test"]], failed.output)
  assert.deepEqual(failed.reused, ["admin#lint", "web#lint"])
  assert.match(failed.output, /'\$24\.00' !== '\$25\.00'/)
  assert.match(failed.output, /Error \[CI_COMMAND_FAILED\]: Command failed \(1\): node --test/)

  at.edit("packages/core/src/index.ts", text => `${text}export const wrong: number = "text"\n`)
  const stopped = at.ci("run", "test", "build")
  assert.deepEqual(stopped.failed, ["core#build"], stopped.output)
  assert.match(stopped.output, /not run 4/)

  // The script's order: the tests start once every lint passed, though turbo.json doesn't say so.
  execFileSync("git", ["checkout", "-q", "."], { cwd: at.root })
  at.edit("package.json", text => text.replace(`"scripts": {`, `"scripts": {\n    "ci": "npm run lint && npm run test",`))
  const ordered = at.ci("plan", "ci", "build").output
  assert.match(ordered, /○ web#lint depends on install\n/)
  assert.match(ordered, /○ core#build depends on install\n/)
  assert.match(ordered, /○ core#test depends on admin#build, admin#lint, core#lint, web#build, web#lint\n/, ordered)
  const ci = at.ci("run", "ci", "build", "--force")
  assert.deepEqual([ci.status, ci.started, ci.passed], [0, all, all], ci.output)
  assert.ok(ci.output.indexOf("▸ core#test") > Math.max(...["admin", "core", "web"].map(name => ci.output.indexOf(`✓ ${name}#lint`))), ci.output)
  at.edit("packages/core/package.json", text => text.replace("oxlint src", "node no-such-file.js"))
  const unlinted = at.ci("run", "ci", "build")
  assert.deepEqual([unlinted.status, unlinted.failed, unlinted.passed], [1, ["core#lint"], ["admin#build", "core#build", "web#build"]], unlinted.output)
  assert.match(unlinted.output, /not run 2/)

  // A script that does something else, beside Turborepo's tasks.
  execFileSync("git", ["checkout", "-q", "."], { cwd: at.root })
  at.edit("package.json", text => text.replace(`"turbo run lint"`, `"echo own lint"`))
  const mixed = at.ci("run", "lint", "build")
  assert.match(mixed.output, /▸ lint +\$ npm run lint/)
  assert.deepEqual(mixed.reused, ["admin#build", "core#build", "web#build"], mixed.output)
})

test("on a host: Turborepo's tasks find Git, and the host hears how each one ended", () => {
  using at = project()
  execFileSync("npm", ["ci"], { cwd: at.root, stdio: "ignore" })
  at.edit("packages/web/package.json", text => text.replace("oxlint src", "oxlint src && git rev-parse --show-toplevel"))
  at.edit("packages/core/test/core.test.mjs", text => text.replace("$24.00", "$25.00"))
  const calls = join(at.root, "node_modules/calls")
  const { status, stdout, stderr } = spawnSync(process.execPath, [bin, "run", "lint", "test", "build", "--format=text"], { cwd: at.root, encoding: "utf8", timeout: 300_000,
    env: { ...localRunEnv(), EFFECT_CI_HOST_WORKSPACE: "1", EFFECT_CI_CALLS: calls, TURBO_LOG_VERBOSITY: "debug" } })
  const output = (stdout + stderr).replaceAll("@turbo-ci/", "")
  assert.notEqual(status, 0, output)
  assert.match(output, new RegExp(`web#lint +│ ${at.root}\\n`))
  const spans = insideSpans(["", ...readFileSync(calls, "utf8").split("\n").filter(Boolean)], Date.now())
  assert.deepEqual(spans.flatMap(({ task }) => task ? [`${task.id.replace("@turbo-ci/", "")} ${task.result} of ${task.of}`] : []).sort(),
    all.map(id => `${id} ${id === "core#test" ? "failed" : "passed"} of 8`))
})

test("a project of one package runs its tasks by their own names", () => {
  using at = project()
  rmSync(join(at.root, "packages"), { recursive: true })
  writeFileSync(join(at.root, "package.json"), JSON.stringify({ name: "one", private: true, packageManager: "npm@11.19.0", scripts: { build: "echo built", test: "echo tested", ship: "echo shipped" }, devDependencies: { turbo: "2.11.10" } }))
  rmSync(join(at.root, "package-lock.json"))
  execFileSync("npm", ["install", "--package-lock-only"], { cwd: at.root, stdio: "ignore" })
  writeFileSync(join(at.root, "turbo.json"), JSON.stringify({ tasks: { build: {}, test: { dependsOn: ["build"], cache: false } } }))
  const { status, output } = at.ci("run", "test", "ship")
  assert.equal(status, 0, output)
  assert.match(output, /▸ build +\$ echo built[^]*▸ test +\$ echo tested/)
  assert.match(output, /▸ ship +\$ npm run ship/)
  assert.match(at.ci("run", "test").output, /⚡ build +reused[^]*test .* always runs: cache: false in turbo\.json/)
  assert.match(at.ci("plan", "test").output, /○ build depends on install\n +\$ echo built\n○ test depends on build\n/)
})

test("without a node_modules, as with Yarn's Plug'n'Play, the root scripts run as they are", () => {
  using at = project()
  rmSync(join(at.root, "packages"), { recursive: true })
  rmSync(join(at.root, "package-lock.json"))
  // Here it is a Turborepo that no install puts there.
  mkdirSync(join(at.root, "none"))
  writeFileSync(join(at.root, "none/package.json"), JSON.stringify({ name: "turbo", version: "2.0.0" }))
  writeFileSync(join(at.root, "package.json"), JSON.stringify({ name: "plug", private: true, packageManager: "npm@11.19.0", workspaces: ["packages/*"], scripts: { build: "turbo run build", ci: "npm run build && npm run build" }, devDependencies: { turbo: "file:./none" } }))
  execFileSync("npm", ["install", "--package-lock-only"], { cwd: at.root, stdio: "ignore" })
  const { status, output } = at.ci("run", "build")
  assert.equal(status, 1, output)
  assert.match(output, /▸ build +\$ npm run build\n/)
  assert.match(at.ci("run", "lint").output, /The install made no node_modules\/\.bin\/turbo, which `turbo run lint` needs/)
  writeFileSync(join(at.root, ".pnp.cjs"), "")
  assert.match(at.ci("plan", "ci").output, /○ ci depends on install\n +\$ npm run ci\n/)
})
