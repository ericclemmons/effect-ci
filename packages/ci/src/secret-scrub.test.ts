import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test, { after } from "node:test"
import * as Config from "effect/Config"
import * as CI from "./index.ts"

// Every temporary directory goes, even when a test fails.
const temporaryDirectories: string[] = []
const temporaryDirectory = (prefix: string) => {
  const directory = mkdtempSync(prefix)
  temporaryDirectories.push(directory)
  return directory
}
after(() => {
  for (const directory of temporaryDirectories) rmSync(directory, { recursive: true, force: true })
})

test("need 22: only the commands CI.env gives the key get it", async (t) => {
  const name = "DEMO_KEY"
  const value = "xy7"
  const previous = { ...process.env }
  t.after(() => { process.env = previous })
  process.env.DEMO_KEY = value
  process.env.EFFECT_CI_ENV = name
  const workflow = CI.workflow("need-22", function* () {
    const w = yield* (yield* CI.Source).checkout()
    yield* CI.step("test", function* () {
      yield* w.exec('test -z "${DEMO_KEY+x}"')
      const key = CI.env({ [name]: Config.Redacted(name) })
      yield* w.exec(`node -e 'if (!process.env.DEMO_KEY) throw Error("Missing DEMO_KEY")'`).pipe(key)
      yield* w.exec(`printf 'ok:%s' "$DEMO_KEY"; printf '%s' "$DEMO_KEY" >&2`).pipe(key)
    })
    yield* CI.step("other", function* () {
      yield* w.exec('test -z "${DEMO_KEY+x}"')
    })
  })
  const plan = await CI.runPromise(workflow, { mode: "plan", output: "silent",
    secrets: { resolve: () => assert.fail("planning must not resolve a secret") } })
  assert.deepEqual(plan.plan.nodes.find(node => node.id === "test")?.secrets, [name])
  const events: CI.RuntimeEvent[] = []
  const result = await CI.runPromise(workflow, { output: "silent", onEvent: event => { events.push(event) } })
  assert.ok(!JSON.stringify([plan, result, events]).includes(value))
  assert.deepEqual(events.flatMap(event => event.type === "step.output" ? [event.text] : []), ["ok:[redacted]", "[redacted]"])
  delete process.env.DEMO_KEY
  await assert.rejects(CI.runPromise(workflow, { output: "silent" }), CI.VariableError)
  await assert.rejects(CI.runPromise(workflow, { output: "silent",
    secrets: { resolve: () => assert.fail("read access does not grant command access") } }), CI.VariableError)
})

test("a retry starts isolated and a split write stays redacted in failure diagnostics", async (t) => {
  const previous = { ...process.env }
  t.after(() => { process.env = previous })
  process.env.EFFECT_CI_ENV = "RETRY_KEY"
  process.env.RETRY_KEY = "retry-canary"
  let attempts = 0
  const action = CI.step("retry", function* () {
    const w = yield* (yield* CI.Source).checkout()
    yield* w.exec('test -z "${RETRY_KEY+x}"')
    attempts++
    return yield* w.exec(`node -e 'const key = process.env.RETRY_KEY; process.stdout.write(key.slice(0, 2)); setTimeout(() => { console.log(key.slice(2)); process.exitCode = 3 }, 10)'`).pipe(CI.env({ RETRY_KEY: Config.Redacted("RETRY_KEY") }))
  }, { retries: { limit: 1, delay: 1 } })
  await assert.rejects(CI.runPromise(CI.workflow("retry", () => action), { output: "silent" }),
    (error: unknown) => error instanceof CI.CommandError && error.output?.stdout === "[redacted]\n")
  assert.equal(attempts, 2)
})

test("a secret read in a step keeps its variable from commands and scrubs its value from their output", async () => {
  const value = "secret-scrub-canary-7f3a"
  const out = join(temporaryDirectory(join(tmpdir(), "scrub-")), "env.txt")
  process.env.SCRUB_TEST_TOKEN = value
  process.env.SCRUB_TEST_PLAIN = "not-a-secret"
  // The same value reaching a command another way, e.g. a tool's config file.
  process.env.SCRUB_TEST_COPY = value
  const probe = CI.step<void>("probe", function* () {
    yield* Config.Redacted("SCRUB_TEST_TOKEN")
    const source = yield* CI.Source
    const workspace = yield* source.checkout()
    yield* workspace.exec(`printf '%s|%s' "\${SCRUB_TEST_TOKEN-unset}" "$SCRUB_TEST_PLAIN" > '${out}'`)
    yield* workspace.exec(`printf 'leak:%s' "$SCRUB_TEST_COPY"; printf 'err:%s' "$SCRUB_TEST_COPY" >&2; exit 3`)
  }).pipe(CI.env({ SCRUB_TEST_PLAIN: Config.String("SCRUB_TEST_PLAIN"), SCRUB_TEST_COPY: Config.String("SCRUB_TEST_COPY") }))
  await assert.rejects(CI.runPromise(CI.workflow("scrub", () => probe), { output: "silent" }), (error: unknown) => {
    const output = (error as CI.CommandError).output
    assert.equal(output?.stdout, "leak:[redacted]")
    assert.equal(output?.stderr, "err:[redacted]")
    return true
  })
  assert.equal(readFileSync(out, "utf8"), "unset|not-a-secret")
  assert.equal(CI.scrubSecrets(`x${value}y`), "x[redacted]y")
  // The CLI process itself keeps it, for its own steps.
  assert.equal(process.env.SCRUB_TEST_TOKEN, value)
})
