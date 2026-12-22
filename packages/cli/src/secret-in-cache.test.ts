// `.effect-ci/cache` travels with a CI cache, so no record in it holds a secret a step had, however it got there.
import assert from "node:assert/strict"
import { execFileSync, spawn, spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"

const bin = fileURLToPath(new URL("./effect-ci.ts", import.meta.url))
const ci = new URL("../../ci/src/index.ts", import.meta.url).href
const redacted = pathToFileURL(fileURLToPath(import.meta.resolve("effect/Redacted"))).href
const workflow = `import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import * as CI from ${JSON.stringify(ci)}
import * as Redacted from ${JSON.stringify(redacted)}
const command = (id: string, command: string, secret = false, options = {}) => CI.step(id, function* () { const w = yield* CI.workspace; if (secret) yield* CI.env("KEY"); yield* w.exec(command, options) })
export const value = CI.step("value", function* () { const w = yield* CI.workspace; const key = yield* CI.secret("KEY"); yield* w.exec("cat app.txt"); return { key: Redacted.value(key) } })
export const name = CI.step("name", function* () { const w = yield* CI.workspace; const key = yield* CI.secret("KEY"); yield* w.exec("cat app.txt"); return { [Redacted.value(key)]: 1 } })
export const body = CI.step("body", function* () { const w = yield* CI.workspace; const key = yield* CI.secret("KEY"); writeFileSync("out.txt", Redacted.value(key)); yield* w.exec("cat app.txt") })
export const traced = command("traced", 'cat app.txt; printf %s "$KEY" > out.txt', true)
export const untraced = command("untraced", 'printf %s "$KEY" | rev > out.txt', true, { trace: false })
export const folder = command("folder", 'mkdir -p dir; cat app.txt; printf %s "$KEY" > dir/out.txt', true)
export const slow = command("slow", 'printf %s "$KEY" > out.txt; sleep 60', true)
export const read = CI.step("read", function* () { const w = yield* CI.workspace; yield* w.exec("cat app.txt"); return yield* w.readFile("out.txt") })
export const readFs = CI.step("read-fs", function* () { const w = yield* CI.workspace; yield* w.exec("cat app.txt"); return { found: ["it is " + readFileSync("out.txt", "utf8")] } })
export const append = command("append", "cat app.txt >> out.txt")
export const move = command("move", "mv out.txt moved.txt")
export const copyMoved = command("copy-moved", "cat moved.txt > copy.txt")
export const moveFolder = command("move-folder", "mv dir moved")
export const copyFolder = command("copy-folder", "cat moved/out.txt > copy.txt")
export const token = command("token", "cat app.txt", true)
const uses = (id: string, path: string) => CI.step(id, function* () { yield* CI.secret("KEY"); const w = yield* CI.workspace; yield* w.exec("cat " + path + " > /dev/null; echo ok") })
export const config = uses("config", "config.json")
export const local = uses("local", "built.txt")
export const copy = command("copy", "cat out.txt > copy.txt")
export const build = command("build", "cat app.txt > built.txt")
export const use = command("use", "cat built.txt > used.txt")
export const clean = command("clean", "cat app.txt > out.txt")
export default CI.workflow("w", function* () { yield* build })\n`
const keys = { "one line": "supersecretvalue123", "many lines": '-----BEGIN KEY-----\nsupersecret"value\\123\n-----END KEY-----' }

const project = (t: test.TestContext, key: string) => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "effect-ci-secret-cache-"))), root = join(base, "project")
  t.after(() => rmSync(base, { recursive: true, force: true }))
  mkdirSync(join(root, ".agents"), { recursive: true })
  writeFileSync(join(root, "package.json"), '{"name":"secret-cache","private":true,"type":"module"}')
  writeFileSync(join(root, ".gitignore"), ".effect-ci\nout.txt\ncopy.txt\nbuilt.txt\nused.txt\nmoved*\ndir\npackage-lock.json\n")
  writeFileSync(join(root, "app.txt"), "app\n")
  writeFileSync(join(root, "config.json"), JSON.stringify({ key }))
  writeFileSync(join(root, ".agents/ci.ts"), workflow)
  const git = (...args: ReadonlyArray<string>) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@localhost", ...args], { cwd: root, stdio: "ignore" })
  git("init", "-q", "-b", "main"); git("add", "-A"); git("commit", "-qm", "one")
  const forms = [key, JSON.stringify(key).slice(1, -1), [...key].reverse().join("")]
  const env = { PATH: process.env.PATH!, HOME: join(base, "home"), CI: "1", KEY: key, EFFECT_CI_ENV: "KEY" } as unknown as NodeJS.ProcessEnv
  /** Runs `step` until it wrote `path`, then kills the CLI. */
  const killed = async (step: string, path: string) => {
    const child = spawn(process.execPath, [bin, "run", step], { cwd: root, env, stdio: "ignore", detached: true })
    const closed = new Promise(resolve => child.on("close", resolve))
    while (!existsSync(join(root, path))) await new Promise(resolve => setTimeout(resolve, 100))
    child.kill("SIGKILL")
    await closed
    try { process.kill(-child.pid!, "SIGKILL") } catch { /* its command ended too */ }
  }
  const log = { last: "" }
  const run = (step: string) => {
    const { status, stdout, stderr } = spawnSync(process.execPath, [bin, "run", step, "--format=text"], { cwd: root, encoding: "utf8", env })
    log.last = stdout + stderr
    assert.equal(status, 0, stdout + stderr)
    const cache = join(root, ".effect-ci")
    const held = readdirSync(cache, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile()).map(entry => join(entry.parentPath, entry.name))
      .filter(path => { const text = readFileSync(path, "utf8"); return forms.some(form => text.includes(form)) })
    assert.deepEqual(held, [], `${step} left the secret in the cache`)
    return new RegExp(`↺ ${step}`).test(stdout + stderr)
  }
  return Object.assign(run, { killed, log, root })
}

for (const [kind, key] of Object.entries(keys)) {
  test(`a step's value never keeps a secret of ${kind}`, { timeout: 60_000 }, t => {
    const run = project(t, key)
    for (const step of ["value", "name"]) { run(step); assert.equal(run(step), false, "it runs again") }
  })
  for (const writer of ["body", "traced"]) test(`a later run never caches what ${writer === "body" ? "a step's code" : "a command"} wrote with a secret of ${kind}`, { timeout: 60_000 }, t => {
    const run = project(t, key)
    run(writer); run("copy")
    assert.equal(run("copy"), false)
  })
}

test("a later run never caches what an untraced command wrote, but does every other file", { timeout: 60_000 }, t => {
  const run = project(t, "supersecretvalue123")
  run("build"); run("untraced"); run("copy")
  assert.equal(run("copy"), false)
  assert.equal(run("build"), true)
  run("use")
  assert.equal(run("use"), true, "written before the secret")
  run("clean"); run("copy")
  assert.equal(run("copy"), true, "another command replaced it")
})

const later: Record<string, ReadonlyArray<string>> = {
  "returns the file": ["traced", "read"],
  "returns the file, read by its own code": ["traced", "readFs"],
  "returns the file a step's code wrote": ["body", "read"],
  "adds to the file": ["traced", "append", "copy"],
  "adds to the file a step's code wrote": ["body", "append", "copy"],
  "moves the file": ["traced", "move", "copyMoved"],
  "moves its folder": ["folder", "moveFolder", "copyFolder"],
}
// `project` fails when a cache file holds the secret after any of them.
for (const [what, steps] of Object.entries(later)) test(`a later run that ${what} doesn't store the secret`, { timeout: 60_000 }, t => {
  const run = project(t, keys["many lines"])
  for (const step of steps) run(step)
})

test("a run killed while a command had the secret leaves its files known", { timeout: 60_000 }, async t => {
  const run = project(t, "supersecretvalue123")
  await run.killed("slow", "out.txt")
  run("copy")
  assert.match(run.log.last, /not cached: 'out\.txt' may hold a secret/)
  run("read"); run("build")
  assert.equal(run("build"), true, "a file from before it is stored")
})

test("a committed file with the secret's value in it is read and reused, one that isn't says why not", { timeout: 60_000 }, t => {
  const run = project(t, "0123456789abcdef")
  run("config")
  assert.equal(run("config"), true)
  writeFileSync(join(run.root, "package.json"), '{"name":"secret-cache","private":true,"type":"module","version":"2.0.0"}')
  assert.equal(run("config"), false, "it asks for the secret before the install, which package.json decides")
  writeFileSync(join(run.root, "built.txt"), "key=0123456789abcdef")
  run("local")
  assert.match(run.log.last, /not cached: 'built\.txt' may hold a secret: it holds a secret's value/)
  assert.equal(run("local"), false)
})
