// End to end through the real CLI: a command sees PATH, HOME, CI and what its step declares; a declared
// value is an input of the step; a failure names what the command didn't get, never a value.
import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

const bin = fileURLToPath(new URL("./effect-ci.ts", import.meta.url))
const ci = new URL("../../ci/src/index.ts", import.meta.url).href

const project = (t: test.TestContext, workflow: string) => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "effect-ci-declared-")))
  const root = join(base, "project"), home = join(base, "home")
  t.after(() => rmSync(base, { recursive: true, force: true }))
  mkdirSync(join(root, ".agents"), { recursive: true })
  mkdirSync(home)
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "declared", private: true, type: "module" }))
  writeFileSync(join(root, "env.mjs"), `import { readFileSync } from "node:fs"
readFileSync("package.json")
console.log("RAN", JSON.stringify({ MODE: process.env.MODE, OTHER_VALUE: process.env.OTHER_VALUE, GITHUB_REF: process.env.GITHUB_REF, PIN: process.env.PIN?.length }))
if (process.env.MODE === "strict" || process.argv[2] === "fail") process.exit(1)\n`)
  writeFileSync(join(root, ".gitignore"), "node_modules\n.effect-ci\n")
  writeFileSync(join(root, ".agents/ci.ts"), `import * as CI from ${JSON.stringify(ci)}\nimport * as Config from "effect/Config"\nimport * as Effect from "effect/Effect"\n${workflow}`)
  for (const args of [["init", "-q", "-b", "main"], ["add", "-A"], ["-c", "user.name=t", "-c", "user.email=t@localhost", "commit", "-qm", "init"]])
    execFileSync("git", args, { cwd: root })
  const run = (env: Readonly<Record<string, string>> = {}) => {
    const result = spawnSync(process.execPath, [bin, "run", "--format=text"], { cwd: root, encoding: "utf8",
      env: { PATH: process.env.PATH, HOME: home, OTHER_VALUE: "hidden-value-1", GITHUB_REF: "refs/heads/x", ...env } })
    return { status: result.status, output: result.stdout + result.stderr }
  }
  return { root, run }
}

const step = (body: string, args = "", variables = "{}") => `export const show = CI.step("show", function* () {
  const w = yield* CI.workspace
  ${body}
  yield* w.exec("node env.mjs${args}")
}).pipe(CI.env(${variables}))
export default CI.workflow("declared", function* () { yield* show })\n`

test("a command sees only what its step declares, and a declared value is an input", { timeout: 120_000 }, t => {
  const { run } = project(t, step("", "", `{ MODE: Config.String("MODE").pipe(Config.option) }`))
  const loose = run({ MODE: "loose" })
  assert.equal(loose.status, 0, loose.output)
  assert.match(loose.output, /RAN \{"MODE":"loose"\}/)
  // The same value: reused. An undeclared one: no input.
  assert.match(run({ MODE: "loose", GITHUB_REF: "refs/heads/y" }).output, /show\s+reused/)
  // Another value, or none: runs again.
  const strict = run({ MODE: "strict" })
  assert.equal(strict.status, 1, strict.output)
  assert.match(run().output, /RAN \{\}/)
  // Set after a pass without it.
  assert.equal(run({ MODE: "strict" }).status, 1)
})

test("a failing command names what it didn't get, never a value", { timeout: 60_000 }, t => {
  const { run } = project(t, step("", " fail"))
  const { status, output } = run()
  assert.equal(status, 1)
  assert.match(output, /didn't get: .*GITHUB_REF.*OTHER_VALUE|didn't get: .*OTHER_VALUE.*GITHUB_REF/)
  assert.doesNotMatch(output, /hidden-value-1/)
})

test("a secret counts by its name: nothing of its value is stored, and rotating it still replays", { timeout: 60_000 }, t => {
  const { root, run } = project(t, step("", "", `{ PIN: Config.Redacted("PIN") }`))
  const first = run({ PIN: "4821-pin" })
  assert.equal(first.status, 0, first.output)
  assert.match(first.output, /"PIN":8/)
  assert.match(run({ PIN: "9999-pin" }).output, /show\s+reused/)
  const steps = join(root, ".effect-ci/cache/node_modules/steps")
  const records = readdirSync(steps).map(name => JSON.parse(readFileSync(join(steps, name), "utf8")).variables)
  assert.ok(records.some(variables => variables.PIN === "secret"), JSON.stringify(records))
})

test("a command's variables are its own, win over its step's, and reach no step it depends on", { timeout: 60_000 }, t => {
  const { run } = project(t, `const before = CI.step("before", function* () { const w = yield* CI.workspace; yield* w.exec("node env.mjs before") })
export const show = CI.step("show", function* () {
  yield* before
  const w = yield* CI.workspace
  yield* w.exec("node env.mjs one").pipe(CI.env({ MODE: "own", PIN: Config.Redacted("PIN") }))
  yield* w.exec("node env.mjs two")
}).pipe(CI.env({ MODE: "step" }))
export default CI.workflow("declared", function* () { yield* show })\n`)
  const { status, output } = run({ PIN: "4821-pin" })
  assert.equal(status, 0, output)
  assert.deepEqual(output.match(/RAN .*/g), ["RAN {}", 'RAN {"MODE":"own","PIN":8}', 'RAN {"MODE":"step"}'])
  assert.doesNotMatch(output, /4821-pin/)
})

test("a variable that isn't set fails before the command starts, by name", { timeout: 60_000 }, t => {
  const { run } = project(t, step("", "", `{ REGISTRY: Config.String("REGISTRY"), PIN: Config.Redacted("PIN") }`))
  const { status, output } = run({ PIN: "4821-pin" })
  assert.equal(status, 1)
  assert.match(output, /REGISTRY is not set/)
  assert.doesNotMatch(output, /RAN|4821-pin/)
})

test("a secret declared as plain is refused", { timeout: 60_000 }, t => {
  const { run } = project(t, step("", "", `{ PIN: Config.String("PIN") }`))
  const { status, output } = run({ PIN: "4821-pin", EFFECT_CI_ENV: "PIN" })
  assert.equal(status, 1)
  assert.match(output, /PIN is a secret: declare it with Config\.Redacted\("PIN"\)/)
  assert.doesNotMatch(output, /RAN|4821-pin/)
})

test("a Config read in the step is an input of it, wherever it is read", { timeout: 60_000 }, t => {
  const yielded = project(t, step(`console.log("MODE is", yield* Config.String("MODE"))`))
  assert.match(yielded.run({ MODE: "a" }).output, /MODE is a/)
  assert.match(yielded.run({ MODE: "a" }).output, /show\s+reused/)
  assert.match(yielded.run({ MODE: "b" }).output, /MODE is b/)
  // Nothing says whether one read inside another Effect is a secret: the step runs every time.
  const nested = project(t, step(`console.log("MODE is", yield* Effect.all([Config.String("MODE")]))`))
  assert.equal(nested.run({ MODE: "a" }).status, 0)
  assert.match(nested.run({ MODE: "b" }).output, /MODE is \[ 'b' \]/)
})

test("a secret read in ci.ts reaches no command and is scrubbed", { timeout: 60_000 }, t => {
  const { run } = project(t, step(`const pin = yield* Config.Redacted("PIN"); console.log("got", String(pin)); yield* w.exec("echo 4821-pin")`))
  const { status, output } = run({ PIN: "4821-pin" })
  assert.equal(status, 0, output)
  assert.match(output, /got <redacted>/)
  assert.match(output, /RAN \{\}/)
  assert.doesNotMatch(output, /(?<!echo )4821-pin/)
})
