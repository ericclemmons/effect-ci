// What a step gets from another step, or from the workflow that made it, is its input: another value runs it
// again, the same one is reused. The real CLI and tracer run in one checkout with one cache.
import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

const bin = fileURLToPath(new URL("./effect-ci.ts", import.meta.url))
const ci = new URL("../../ci/src/index.ts", import.meta.url).href
const redacted = import.meta.resolve("effect/Redacted")

const project = (t: test.TestContext, workflow: string) => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "effect-ci-step-values-"))), root = join(base, "project")
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const write = (path: string, text: string) => { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text) }
  write("package.json", '{"private":true,"type":"module"}')
  write(".gitignore", ".effect-ci\ndist\n")
  write("app.txt", "app\n"); write("mode.txt", "quick"); write("docs/a.md", "a"); write("src/a.ts", "a")
  write(".agents/ci.ts", `import * as CI from ${JSON.stringify(ci)}\nimport * as Redacted from ${JSON.stringify(redacted)}
const run = (command: string) => function* () { const w = yield* CI.workspace; yield* w.exec(command) }
const verify = (mode: string) => CI.step("verify", run("cat app.txt; echo tests=" + mode))
const pick = CI.step("pick", function* () { const w = yield* CI.workspace; yield* w.exec("cat mode.txt"); return (yield* w.readFile("mode.txt"))!.trim() })\n${workflow}\n`)
  const git = (...args: ReadonlyArray<string>) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@localhost", ...args], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim()
  git("init", "-q", "-b", "main")
  const commit = () => { git("add", "-A"); git("commit", "-qm", "x", "--allow-empty"); return git("rev-parse", "HEAD") }
  commit()
  return { write, commit, run: (extra: Record<string, string> = {}) => {
    const { status, stdout, stderr } = spawnSync(process.execPath, [bin, "run", "--format=text", "-v"], { cwd: root, encoding: "utf8",
      env: { PATH: process.env.PATH!, HOME: join(base, "home"), CI: "1", ...extra } as unknown as NodeJS.ProcessEnv })
    const output = stdout + stderr
    assert.equal(status, 0, output)
    return { output, reused: (step = "verify") => new RegExp(`↺ ${step}`).test(output) }
  } }
}
const workflow = (body: string) => `export default CI.workflow("w", function* () { ${body} })`

/** Each decides what `verify` does by mode.txt, which none of verify's own commands reads. */
const ways: Readonly<Record<string, string>> = {
  "from a step it yields": `const it = CI.step("verify", function* () { const mode = yield* pick; const w = yield* CI.workspace; yield* w.exec("cat app.txt; echo tests=" + mode) })\n${workflow("yield* it")}`,
  "from the workflow, which got it from a step": workflow("yield* verify(yield* pick)"),
  "from the workflow, which read a file": workflow('const w = yield* CI.workspace; yield* verify((yield* w.readFile("mode.txt"))!.trim())'),
  "from a file its own code reads": `const it = CI.step("verify", function* () { const w = yield* CI.workspace; const mode = (yield* w.readFile("mode.txt"))!.trim(); yield* w.exec("cat app.txt; echo tests=" + mode) })\n${workflow("yield* it")}`,
  "from a step it yields after a command": `const it = CI.step("verify", function* () { const w = yield* CI.workspace; yield* w.exec("cat app.txt"); const mode = yield* pick; yield* w.exec("echo tests=" + mode + "; cat app.txt") })\n${workflow("yield* it")}`,
  "from the step that made it": `const outer = CI.step("outer", function* () { const mode = yield* pick; yield* verify(mode) })\n${workflow("yield* outer")}`,
  "inside an object": `const both = CI.step("both", function* () { const mode = yield* pick; const w = yield* CI.workspace; yield* w.exec("cat app.txt"); return { workspace: w, modes: [mode] } })
${workflow("const { modes } = yield* both; yield* verify(modes[0]!)")}`,
}
for (const [name, source] of Object.entries(ways)) test(`a step runs again when it gets another value ${name}`, { timeout: 90_000 }, t => {
  const { run, write } = project(t, source)
  assert.match(run().output, /tests=quick/)
  assert.equal(run().reused(), true, "the same value")
  write("mode.txt", "full")
  assert.match(run().output, /tests=full/)
  const again = run()
  assert.match(again.output, /tests=full/)
  assert.equal(again.reused(), true, again.output)
})

test("publish never says the version of an earlier run, and the miss says why", { timeout: 60_000 }, t => {
  const { run, write } = project(t, `const publish = CI.step("publish", function* () { const v = yield* pick; const w = yield* CI.workspace; yield* w.exec("cat app.txt; echo publishing " + v) })\n${workflow("yield* publish")}`)
  write("mode.txt", "1.0.0"); assert.match(run().output, /publishing 1\.0\.0/)
  write("mode.txt", "2.0.0")
  const { output } = run()
  assert.match(output, /publishing 2\.0\.0/); assert.doesNotMatch(output, /publishing 1\.0\.0/)
  assert.match(output, /cache miss, what pick gave it changed/)
})

test("a step the workflow makes from source.changed() runs again on another answer, not on every commit", { timeout: 90_000 }, t => {
  const { run, write, commit } = project(t, workflow('const source = yield* CI.Source; yield* verify((yield* source.changed("docs/**")) ? "full" : "quick")'))
  let base = commit()
  const next = (path: string, text: string) => {
    write(path, text)
    const head = commit(), result = run({ EFFECT_CI_EVENT: "push", GITHUB_REF: "refs/heads/main", EFFECT_CI_REVISION: head, EFFECT_CI_BASE_REVISION: base })
    base = head
    return result
  }
  assert.match(next("src/a.ts", "b").output, /tests=quick/)
  assert.equal(next("src/a.ts", "c").reused(), true, "another commit, the same answer")
  assert.match(next("docs/a.md", "b").output, /tests=full/)
})

test("a value that can't be compared runs the step again, and says so", { timeout: 60_000 }, t => {
  const { run } = project(t, `const key = CI.step("key", function* () { return Redacted.make("hidden") })
const it = CI.step("verify", function* () { yield* key; const w = yield* CI.workspace; yield* w.exec("cat app.txt") })\n${workflow("yield* it")}`)
  run()
  const { output, reused } = run()
  assert.equal(reused(), false)
  assert.match(output, /cache miss, what key gave it can't be compared/)
})

test("a build and its deploy are both reused, and a change to what a later step reads runs it", { timeout: 60_000 }, t => {
  const { run, write } = project(t, `const deploy = CI.step("deploy", run("cat dist/out.txt mode.txt"))
const it = CI.step("verify", function* () { const w = yield* CI.workspace; yield* w.exec("mkdir -p dist; cat app.txt > dist/out.txt"); yield* deploy })\n${workflow("yield* it")}`)
  run()
  assert.equal(run().reused(), true)
  write("mode.txt", "full")
  assert.match(run().output, /full/)
})
