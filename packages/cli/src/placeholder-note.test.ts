// A step on a host gets a placeholder, not the secret. A file that holds one is said, and the step still passes.
import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { placeholderNotes } from "@effect-ci/ci/internal"

const bin = fileURLToPath(new URL("./effect-ci.ts", import.meta.url)), ci = new URL("../../ci/src/index.ts", import.meta.url).href

const run = (t: test.TestContext, command: string, env: Record<string, string>) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "effect-ci-placeholder-")))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }))
  mkdirSync(join(root, ".agents"))
  const files = { "package.json": '{"name":"notes","private":true,"type":"module"}', ".gitignore": ".effect-ci\nhome\ndist\n", "README.md": "It shows effect-ci-secret-SENTRY_DSN-end.\n",
    ".agents/ci.ts": `import * as CI from ${JSON.stringify(ci)}
const build = CI.step("build", function* () { const w = yield* CI.workspace; yield* CI.env("SENTRY_DSN"); yield* w.exec(${JSON.stringify(command)}) })
export default CI.workflow("w", function* () { yield* build })\n` }
  for (const [name, text] of Object.entries(files)) writeFileSync(join(root, name), text)
  const git = (...args: ReadonlyArray<string>) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@localhost", ...args], { cwd: root, stdio: "ignore" })
  git("init", "-q", "-b", "main"); git("add", "-A"); git("commit", "-qm", "one")
  const { status, stdout, stderr } = spawnSync(process.execPath, [bin, "run", "--format=text"], { cwd: root, encoding: "utf8", timeout: 30_000,
    env: { PATH: process.env.PATH!, HOME: join(root, "home"), CI: "1", EFFECT_CI_ENV: "SENTRY_DSN", ...env } as unknown as NodeJS.ProcessEnv })
  return { status, output: stdout + stderr }
}
const host = { EFFECT_CI_HOST_WORKSPACE: "1", SENTRY_DSN: "effect-ci-secret-SENTRY_DSN-end" }
const way = "If this ends up in the browser, it isn't a secret: put the value in a file of the project, such as .env.production, or write it in the command."

test("a file with the placeholder is named, with its secret and the way out, and the step passes", { timeout: 60_000 }, t => {
  const { status, output } = run(t, `mkdir -p dist && echo "const dsn = '$SENTRY_DSN'" > dist/index.js && echo fine > dist/other.js`, host)
  assert.equal(status, 0, output)
  assert.deepEqual(placeholderNotes(output), [`dist/index.js contains the placeholder of SENTRY_DSN, not its value. ${way}`], output)
})
test("many files take one line", { timeout: 60_000 }, t => {
  const { output } = run(t, "mkdir -p dist && for i in 1 2 3 4; do echo $SENTRY_DSN > dist/$i.js; done", host)
  assert.deepEqual(placeholderNotes(output), [`dist/1.js, dist/2.js and 2 more contain the placeholder of SENTRY_DSN, not its value. ${way}`], output)
})
test("nothing is said of a step that only sends it", { timeout: 60_000 }, t => {
  assert.deepEqual(placeholderNotes(run(t, 'test -n "$SENTRY_DSN"', host).output), [])
})
test("a real value on your own machine is never printed, nor its file named", { timeout: 60_000 }, t => {
  const { status, output } = run(t, "mkdir -p dist && echo $SENTRY_DSN > dist/index.js", { SENTRY_DSN: "a-real-value-1234" })
  assert.equal(status, 0, output)
  assert.doesNotMatch(output, /a-real-value-1234|dist\/index\.js contains/)
})
