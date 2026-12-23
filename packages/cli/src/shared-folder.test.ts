// Steps that share a folder ship their own files, or the run fails: never what a build beside them wrote.
// The real CLI runs each shape twice: as a host's Container starts it, and as on your own machine.
import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

const bin = fileURLToPath(new URL("./effect-ci.ts", import.meta.url))
const ci = new URL("../../ci/src/index.ts", import.meta.url).href
const files = {
  "package.json": '{"name":"shared-folder","private":true,"type":"module"}',
  "package-lock.json": '{"name":"shared-folder","lockfileVersion":3,"requires":true,"packages":{"":{"name":"shared-folder"}}}\n',
  ".gitignore": ".effect-ci\nhome\ndist*\nshipped\n",
  // As people write it: it empties dist, works for a while, and writes to dist.
  "build.mjs": `import { mkdirSync, rmSync, writeFileSync } from "node:fs"
const [, , name, out = "dist"] = process.argv
// Not both at the very same moment: the file system may refuse that, and then there is nothing to notice.
if (name === "web") await new Promise(done => setTimeout(done, 200))
rmSync(out, { recursive: true, force: true, maxRetries: 5 }); mkdirSync(out, { recursive: true }); writeFileSync(out + "/index.html", name)
await new Promise(done => setTimeout(done, 500))
mkdirSync(out, { recursive: true }); writeFileSync(out + "/" + name + ".js", name)\n`,
  "ship.mjs": `import { appendFileSync, readdirSync, readFileSync } from "node:fs"
const [, , name, out = "dist"] = process.argv
appendFileSync("shipped", name + ": " + readFileSync(out + "/index.html", "utf8") + " " + readdirSync(out).sort().join(" ") + "\\n")\n`,
}
const common = `import * as CI from ${JSON.stringify(ci)}
const build = (name: string, out = "") => CI.step("build-" + name, function* () { const w = yield* CI.workspace; return yield* w.exec("node build.mjs " + name + " " + out) })
const deploy = (name: string, out = "", of = build(name, out)) => CI.step("deploy-" + name, function* () { const w = yield* of; yield* w.exec("node ship.mjs " + name + " " + out) })
`
const workflow = (body: string) => `export default CI.workflow("w", function* () { ${body} })\n`

const run = (t: test.TestContext, shape: string, host: boolean) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "effect-ci-shared-folder-")))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }))
  mkdirSync(join(root, ".agents"))
  for (const [name, text] of Object.entries({ ...files, ".agents/ci.ts": common + shape })) writeFileSync(join(root, name), text)
  const git = (...args: ReadonlyArray<string>) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@localhost", ...args], { cwd: root, stdio: "ignore" })
  git("init", "-q", "-b", "main"); git("add", "-A"); git("commit", "-qm", "one")
  const { status, stdout, stderr } = spawnSync(process.execPath, [bin, "run", "--format=text"], { cwd: root, encoding: "utf8",
    env: { PATH: process.env.PATH!, HOME: join(root, "home"), CI: "1", ...(host ? { EFFECT_CI_HOST_WORKSPACE: "1" } : {}) } as unknown as NodeJS.ProcessEnv })
  let shipped: ReadonlyArray<string> = []
  try { shipped = readFileSync(join(root, "shipped"), "utf8").trim().split("\n").sort() } catch { /* Nothing did. */ }
  return { ok: status === 0, output: stdout + stderr, shipped }
}
const own = (...names: ReadonlyArray<string>) => names.map(name => `${name}: ${name} ${["index.html", `${name}.js`].sort().join(" ")}`)

/** What a host and your own machine do: the files that ship, or the steps the error names. */
const shapes: Readonly<Record<string, { readonly shape: string; readonly host: ReadonlyArray<string> | RegExp; readonly local?: ReadonlyArray<string> | RegExp }>> = {
  "two deploys inside one step": {
    shape: `const both = CI.all([deploy("app"), deploy("web")])
const release = CI.step("release", function* () { yield* both })\n${workflow("yield* release")}`,
    host: own("app", "web"), local: /'build-(app|web)' and 'build-(app|web)' both change dist\/\S+, and '\S+' uses it/ },
  "two deploys made while the workflow runs": {
    shape: workflow('yield* CI.all([deploy("app"), deploy("web")])'),
    host: own("app", "web"), local: /both change dist\// },
  "two deploys in order": { shape: workflow('yield* deploy("app"); yield* deploy("web")'), host: own("app", "web"), local: own("app", "web") },
  "two deploys with a folder each": {
    shape: workflow('yield* CI.all([deploy("app", "dist-app"), deploy("web", "dist-web")])'), host: own("app", "web"), local: own("app", "web") },
  "one step that uses two builds": {
    shape: `const app = build("app"), web = build("web")
const release = CI.step("release", function* () { const [w] = yield* CI.all([app, web]); yield* w.exec("node ship.mjs app") })\n${workflow("yield* release")}`,
    host: /'build-app' and 'build-web' both change dist\/\S+, and 'release' uses it/, local: /'build-(app|web)' and 'build-(app|web)' both change dist\/\S+, and 'release' uses it/ },
  "a command after two builds": {
    shape: workflow('const [w] = yield* CI.all([build("app"), build("web")]); yield* w.exec("node ship.mjs app")'),
    host: /'build-app' and 'build-web' both change dist\//, local: /'build-(app|web)' and 'build-(app|web)' both change dist\// },
  "a build another deploy replaced": {
    shape: workflow(`const app = build("app"); yield* CI.all([deploy("app", "", app), deploy("web")]); yield* deploy("later", "", app)`),
    host: /'build-app' and 'deploy-web' both change dist\/\S+, and 'deploy-later' uses it/, local: /both change dist\// },
  // On your own machine nothing tells: `lint` and `test` may well write the same file, and both be right.
  "two steps that each build and ship": {
    shape: `const ship = (name: string) => CI.step("ship-" + name, function* () { const w = yield* CI.workspace; yield* w.exec("node build.mjs " + name); yield* w.exec("node ship.mjs " + name) })
const both = CI.all([ship("app"), ship("web")])
const release = CI.step("release", function* () { yield* both })\n${workflow("yield* release")}`,
    host: own("app", "web") },
}
for (const [name, { shape, ...expected }] of Object.entries(shapes)) for (const where of ["host", "local"] as const) if (expected[where])
  test(`${name}: ${where === "host" ? "a host" : "your own machine"}`, { timeout: 60_000 }, t => {
    const { ok, output, shipped } = run(t, shape, where === "host"), right = expected[where]!
    if (right instanceof RegExp) {
      assert.equal(ok, false, output)
      assert.match(output, right)
    } else {
      assert.equal(ok, true, output)
      assert.deepEqual(shipped, right, output)
    }
  })

test("on your own machine, independent steps still run at the same time", { timeout: 60_000 }, t => {
  // Each waits for the other one to have started.
  const meets = (name: string, other: string) => `CI.step("${name}", function* () { const w = yield* CI.workspace; yield* w.exec("touch dist-${name}; for i in $(seq 100); do [ -e dist-${other} ] && exit 0; sleep 0.1; done; exit 1") })`
  const { ok, output } = run(t, workflow(`yield* CI.all([${meets("lint", "test")}, ${meets("test", "lint")}])`), false)
  assert.equal(ok, true, output)
})
