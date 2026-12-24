// Steps that share a folder ship their own files, or the run fails: never what a build beside them wrote.
// The real CLI runs each shape twice: as a host's Container starts it, and as on your own machine.
import assert from "node:assert/strict"
import { execFileSync, spawn, spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

const bin = fileURLToPath(new URL("./effect-ci.ts", import.meta.url))
const ci = new URL("../../ci/src/index.ts", import.meta.url).href
const effect = import.meta.resolve("effect/Effect")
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

const run = (t: test.TestContext, shape: string, host: boolean, extra: Record<string, string> = {}, own: Record<string, string> = {}, installed?: Record<string, string>) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "effect-ci-shared-folder-")))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }))
  mkdirSync(join(root, ".agents"))
  mkdirSync(join(root, "dep"))
  // An empty shape: the project has no ci.ts.
  for (const [name, text] of Object.entries({ ...files, ...own, ...(shape ? { ".agents/ci.ts": common + shape } : {}) })) writeFileSync(join(root, name), text)
  const git = (...args: ReadonlyArray<string>) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@localhost", ...args], { cwd: root, stdio: "ignore" })
  git("init", "-q", "-b", "main"); git("add", "-A"); git("commit", "-qm", "one")
  const trace = join(root, ".git/install.json")
  if (installed) {
    for (const [name, text] of Object.entries(installed)) { mkdirSync(dirname(join(root, name)), { recursive: true }); writeFileSync(join(root, name), text) }
    writeFileSync(trace, JSON.stringify({ scripts: [{ cwd: root, reads: [], readDirs: [], writes: Object.keys(installed).map(name => join(root, name)) }], links: {} }))
  }
  const { status, stdout, stderr } = spawnSync(process.execPath, [bin, "run", ...(shape ? [] : ["lint"]), "--format=text"], { cwd: root, encoding: "utf8", timeout: 30_000,
    env: { PATH: process.env.PATH!, HOME: join(root, "home"), CI: "1", ...(host ? { EFFECT_CI_HOST_WORKSPACE: "1" } : {}), ...(installed ? { EFFECT_CI_INSTALL_TRACE: trace } : {}), ...extra } as unknown as NodeJS.ProcessEnv })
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
    host: own("app", "web"), local: /'build-(app|web)' and 'build-(app|web)' both change dist\/\S+, and '\S+' read it/ },
  "two deploys made while the workflow runs": {
    shape: workflow('yield* CI.all([deploy("app"), deploy("web")])'),
    host: own("app", "web"), local: /both change dist\// },
  "two deploys in order": { shape: workflow('yield* deploy("app"); yield* deploy("web")'), host: own("app", "web"), local: own("app", "web") },
  "two deploys with a folder each": {
    shape: workflow('yield* CI.all([deploy("app", "dist-app"), deploy("web", "dist-web")])'), host: own("app", "web"), local: own("app", "web") },
  "one step that uses two builds": {
    shape: `const app = build("app"), web = build("web")
const release = CI.step("release", function* () { const [w] = yield* CI.all([app, web]); yield* w.exec("node ship.mjs app") })\n${workflow("yield* release")}`,
    host: /'release' uses 'build-app' and 'build-web', and both wrote dist\/\S+\./, local: /'build-(app|web)' and 'build-(app|web)' both change dist\/\S+, and 'release' read it/ },
  "a command after two builds": {
    shape: workflow('const [w] = yield* CI.all([build("app"), build("web")]); yield* w.exec("node ship.mjs app")'),
    host: /uses 'build-app' and 'build-web', and both wrote dist\//, local: /'build-(app|web)' and 'build-(app|web)' both change dist\// },
  "a build another deploy replaced": {
    shape: workflow(`const app = build("app"); yield* CI.all([deploy("app", "", app), deploy("web")]); yield* deploy("later", "", app)`),
    host: /'deploy-later' uses dist\/\S+ from 'build-app', but 'build-web' (changed|removed) it since\./, local: /both change dist\// },
  // On your own machine nothing tells: `lint` and `test` may well write the same file, and both be right.
  "two steps that each build and ship": {
    shape: `const ship = (name: string) => CI.step("ship-" + name, function* () { const w = yield* CI.workspace; yield* w.exec("node build.mjs " + name); yield* w.exec("node ship.mjs " + name) })
const both = CI.all([ship("app"), ship("web")])
const release = CI.step("release", function* () { yield* both })\n${workflow("yield* release")}`,
    host: own("app", "web") },
  "two steps that write the same file, and nobody uses it": {
    shape: `const types = CI.step("types", function* () { const w = yield* CI.workspace; yield* w.exec("echo same > dist-info") })
const app = CI.step("build-app", function* () { const w = yield* CI.workspace; return yield* w.exec("echo same > dist-info; node build.mjs app") })\n${workflow('yield* CI.all([types, deploy("app", "", app)])')}`,
    host: own("app"), local: own("app") },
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

// On a host, just before a step's command: each file of the steps it uses is as the last of them left it.
const step = (id: string, command: string, uses = "CI.workspace") => `CI.step("${id}", function* () { const w = yield* ${uses}; return yield* w.exec(${JSON.stringify(command)}) })`
const ship = (id: string, uses: string, file = "dist-f") => step(id, `echo "${id}: $(cat ${file} 2>/dev/null || echo gone)" >> shipped`, uses)
const inRelease = (steps: string, body: string) => `${steps}\nconst release = CI.step("release", function* () { ${body} })\n${workflow("yield* release")}`
const twoBuilds = `const A = ${step("A", "echo app > dist-f")}, B = ${step("B", "echo web > dist-f")}`
const chain = `const gen = ${step("gen", "echo gen > dist-f")}, top = ${step("build", "echo build > dist-f", "gen")}`
const hostShapes: Readonly<Record<string, readonly [shape: string, right: ReadonlyArray<string> | RegExp]>> = {
  "two builds in order, then a deploy of the first": [inRelease(twoBuilds, `yield* A; yield* B; yield* ${ship("deploy", "A")}`), /'deploy' uses dist-f from 'A', but 'B' changed it since\. Give each deploy its own build and make it a step of the workflow, or yield 'B' in 'deploy' if it may use what 'B' wrote/],
  "two builds in order, and the step itself goes on": [inRelease(twoBuilds, `yield* A; const w = yield* B; yield* w.exec('echo "release: $(cat dist-f)" >> shipped')`), ["release: web"]],
  "the first asked for again after the second": [inRelease(twoBuilds, `yield* A; yield* B; const w = yield* A; yield* w.exec('cat dist-f >> shipped')`), /'release' uses 'A' and 'B', and both wrote dist-f/],
  "each deployed before the next is built": [inRelease(twoBuilds, `yield* A; yield* ${ship("deploy-app", "A")}; yield* B; yield* ${ship("deploy-web", "B")}`), ["deploy-app: app", "deploy-web: web"]],
  "a build on top of what it uses": [inRelease(chain, `yield* ${step("deploy", 'cat dist-f >> shipped', "top; yield* gen")}`), ["build"]],
  "a step beside that build, which only uses the first": [inRelease(chain, `yield* CI.all([top, ${ship("lint", "gen")}])`), /'lint' uses dist-f from 'gen', but 'build' changed it since/],
  "a build that removes a file of the one it uses": [inRelease(`const gen = ${step("gen", "echo gen > dist-f")}, top = ${step("build", "rm dist-f", "gen")}`, `yield* ${step("deploy", '[ ! -e dist-f ] && echo gone >> shipped', "gen; yield* top")}`), ["gone"]],
  "an unrelated step removes it": [inRelease(`const gen = ${step("gen", "echo gen > dist-f")}, clean = ${step("clean", "rm -f dist-f")}`, `yield* gen; yield* clean; yield* ${ship("deploy", "gen")}`), /'deploy' uses dist-f from 'gen', but 'clean' removed it since/],
  "two builds inside a step that only groups them": [inRelease(twoBuilds, `const w = yield* CI.step("builds", function* () { const [, w] = yield* CI.all([A, B]); return w }); yield* w.exec("cat dist-f >> shipped")`), /'release' uses 'A' and 'B', and both wrote dist-f/],
  "both wrote the same": [inRelease(`const A = ${step("A", "echo same > dist-f")}, B = ${step("B", "echo same > dist-f")}`, `yield* CI.all([A, B]); yield* ${ship("deploy", "A")}`), ["deploy: same"]],
  "links to different places": [inRelease(`const A = ${step("A", "mkdir -p dist-a; ln -sfn dist-a dist-current")}, B = ${step("B", "mkdir -p dist-b; ln -sfn dist-b dist-current")}`, `yield* CI.all([A, B]); yield* ${ship("deploy", "A", "dist-current/x")}`), /'deploy' uses dist-current from 'A', but 'B' changed it since/],
  "no longer executable": [inRelease(`const A = ${step("A", "echo x > dist-f; chmod +x dist-f")}, B = ${step("B", "chmod -x dist-f")}`, `yield* A; yield* B; yield* ${ship("deploy", "A")}`), /'deploy' uses dist-f from 'A', but 'B' changed it since/],
  "the step around it changed it on purpose": [inRelease(twoBuilds, `const w = yield* A; yield* w.exec("echo stamped > dist-f"); yield* ${ship("deploy", "A")}`), ["deploy: stamped"]],
  // The two limits (packages/ci/WORKFLOW.md): it gets nothing wrong of its own, but more than its own, or a generated dependency.
  "LIMIT: a file left over from another build": [inRelease(`const A = ${step("A", "mkdir -p dist; echo a > dist/a")}, B = ${step("B", "mkdir -p dist; echo b > dist/b")}`, `yield* A; yield* ${step("deploy", 'echo "$(ls dist | tr "\\n" " ")" >> shipped', "B")}`), ["a b"]],
  "LIMIT: files generated into node_modules": [inRelease(`const A = ${step("A", "mkdir -p node_modules/.gen; echo app > node_modules/.gen/f")}, B = ${step("B", "mkdir -p node_modules/.gen; echo web > node_modules/.gen/f")}`, `yield* CI.all([A, B]); yield* ${ship("deploy", "A", "node_modules/.gen/f")}`), ["deploy: web"]],
}
for (const [name, [shape, right]] of Object.entries(hostShapes)) test(`a host: ${name}`, { timeout: 60_000 }, t => {
  const { ok, output, shipped } = run(t, shape, true)
  assert.equal(ok, !(right instanceof RegExp), output)
  if (right instanceof RegExp) assert.match(output, right)
  else assert.deepEqual(shipped, right, output)
})

test("a host: files its steps' own code writes, without a command", { timeout: 60_000 }, t => {
  const { ok, output } = run(t, `import * as Effect from ${JSON.stringify(effect)}\n` + inRelease(`const own = (id: string) => CI.step(id, function* () { const w = yield* CI.workspace; (yield* Effect.promise(() => import("node:fs"))).writeFileSync("dist-f", id); return w }), A = own("A"), B = own("B")`, `yield* A; yield* ${step("other", "true")}; yield* B; yield* ${ship("deploy", "A")}`), true, {}, {}, {})
  assert.equal(ok, false, output)
  assert.match(output, /'deploy' uses dist-f from 'A', but 'B' changed it since/)
})

// A host installs before the CLI starts, and says which files the install wrote. Then no step runs a command for it.
for (const [name, build, right] of [
  ["the same again", "echo install > dist-types", ["lint: install"]],
  ["something else", "echo build > dist-types", /'lint' uses dist-types from 'install', but 'build' changed it since/],
] as const) test(`a host's own install generates a file, and a build beside lint writes ${name}`, { timeout: 60_000 }, t => {
  const { ok, output, shipped } = run(t, inRelease(`const top = ${step("build", build)}`, `yield* top; yield* ${ship("lint", "CI.workspace", "dist-types")}`), true, {}, {}, { "dist-types": "install\n" })
  assert.equal(ok, !(right instanceof RegExp), output)
  if (right instanceof RegExp) assert.match(output, right)
  else assert.deepEqual(shipped, right, output)
})

// What the real tools leave behind: lint, build and deploy of one project get no error, in either order.
for (const [name, lint, build, ships, installed] of [
  ["Nuxt: the install, lint and build each generate .nuxt", "mkdir -p dist-nuxt; echo types > dist-nuxt/types.d.ts", "rm -rf dist-nuxt dist-output; mkdir -p dist-nuxt dist-output; echo types > dist-nuxt/types.d.ts; echo built > dist-output/server", "dist-output/server", { "dist-nuxt/types.d.ts": "types\n" }],
  ["Vite+: lint and build each keep a cache in node_modules", "mkdir -p node_modules/.vite; echo lint > node_modules/.vite/task", "mkdir -p node_modules/.vite dist-output; echo build > node_modules/.vite/task; echo built > dist-output/server", "dist-output/server", {}],
] as const) for (const order of ["Build, Lint, Deploy", "Lint, Build, Deploy", "Deploy, Lint"]) test(`a host: ${name}; ${order}`, { timeout: 60_000 }, t => {
  const { ok, output, shipped } = run(t, inRelease(`const Lint = ${step("lint", lint)}, Build = ${step("build", build)}, Deploy = ${ship("deploy", "Build", ships)}`, `yield* CI.all([${order}])`), true, {}, {}, installed)
  assert.equal(ok, true, output)
  assert.deepEqual(shipped, ["deploy: built"], output)
})

test("a host: the first step removes a file of the host's install", { timeout: 60_000 }, t => {
  const { ok, output } = run(t, inRelease(`const clean = ${step("clean", "rm dist-types")}`, `yield* clean; yield* ${ship("deploy", "CI.workspace", "dist-types")}`), true, {}, {}, { "dist-types": "install\n" })
  assert.equal(ok, false, output)
  assert.match(output, /'deploy' uses dist-types from 'install', but 'clean' removed it since/)
})

for (const [name, shape] of [["with a ci.ts", workflow(`yield* ${step("lint", "true")}`)], ["without one", ""]] as const) test(`a host: nothing looks at the checkout for one step after the host's install, ${name}`, { timeout: 60_000 }, t => {
  // In the helper's place: it keeps what it's asked, and never answers.
  const look = mkdtempSync(join(tmpdir(), "effect-ci-no-look-")), heard = join(look, "heard")
  execFileSync("mkfifo", [join(look, "ask"), join(look, "answer")])
  const helper = spawn("/bin/sh", ["-c", `exec cat "${join(look, "ask")}" > "${heard}"`], { stdio: "ignore" })
  t.after(() => { helper.kill("SIGKILL"); rmSync(look, { recursive: true, force: true }) })
  const { ok, output } = run(t, shape, true, { EFFECT_CI_LOOK: look }, { "package.json": '{"name":"shared-folder","private":true,"type":"module","scripts":{"lint":"true"}}' }, {})
  assert.equal(existsSync(heard) ? readFileSync(heard, "utf8") : "", "", "it asked for a look")
  assert.equal(ok, true, output)
})

test("on your own machine, independent steps still run at the same time", { timeout: 60_000 }, t => {
  // Each waits for the other one to have started.
  const meets = (name: string, other: string) => `CI.step("${name}", function* () { const w = yield* CI.workspace; yield* w.exec("touch dist-${name}; for i in $(seq 100); do [ -e dist-${other} ] && exit 0; sleep 0.1; done; exit 1") })`
  const { ok, output } = run(t, workflow(`yield* CI.all([${meets("lint", "test")}, ${meets("test", "lint")}])`), false)
  assert.equal(ok, true, output)
})

// A server never ends by itself, so on a host the tests beside it would wait for their turn without end.
const beside = (first: string, how = "CI.all([server, tests])") => `import * as Effect from ${JSON.stringify(effect)}
const step = (id: string, command: string) => CI.step(id, function* () { const w = yield* CI.workspace; yield* w.exec(command) })
const server = step("server", ${JSON.stringify(first)}), tests = step("tests", "touch dist-stop")
const check = CI.step("check", function* () { yield* ${how} })\n${workflow("yield* check")}`
const serves = "until [ -e dist-stop ]; do sleep 0.1; done"
for (const how of ["CI.all([server, tests])", "Effect.race(server, tests)"]) test(`a server beside its tests ends with an error that names both on a host: ${how}`, { timeout: 60_000 }, t => {
  const { ok, output } = run(t, beside(serves, how), true, { EFFECT_CI_TURN_SILENCE_MS: "2000" })
  if (how.startsWith("CI.all")) assert.equal(ok, false, output)
  assert.match(output, /'tests' waits for 'server' to finish: they share a folder\./)
  assert.match(output, /'server' printed nothing for 2 seconds while 'tests' waited for it to end\./)
})
test("a server beside its tests: your own machine runs both", { timeout: 60_000 }, t => {
  const { ok, output } = run(t, beside(serves), false, { EFFECT_CI_TURN_SILENCE_MS: "2000" })
  assert.equal(ok, true, output)
})
test("a slow command that prints isn't taken for a server", { timeout: 60_000 }, t => {
  const { ok, output } = run(t, beside("for i in 1 2 3 4 5 6; do sleep 0.6; echo $i; done"), true, { EFFECT_CI_TURN_SILENCE_MS: "2000" })
  assert.equal(ok, true, output)
})

for (const where of ["host", "local"] as const) for (const writes of ["the same", "something else"]) test(`a build generates again what the install did, and writes ${writes}: ${where === "host" ? "a host" : "your own machine"}`, { timeout: 60_000 }, t => {
  const dep = '"dependencies":{"dep":"file:./dep"}'
  const { ok, output } = run(t, `const make = (id: string, command: string) => CI.step(id, function* () { const w = yield* CI.workspace; yield* w.exec(command) })
const all = CI.all([make("build", "echo ${writes === "the same" ? "install" : "build"} > dist-types"), make("lint", "sleep 0.5; cat dist-types")])
const check = CI.step("check", function* () { yield* all })\n${workflow("yield* check")}`, where === "host", {}, {
    "package.json": `{"name":"shared-folder","private":true,"type":"module","scripts":{"postinstall":"echo install > dist-types"},${dep}}`,
    "dep/package.json": '{"name":"dep","version":"1.0.0"}',
    "package-lock.json": `{"name":"shared-folder","lockfileVersion":3,"requires":true,"packages":{"":{"name":"shared-folder","hasInstallScript":true,${dep}},"dep":{"version":"1.0.0"},"node_modules/dep":{"resolved":"dep","link":true}}}`,
    ".gitignore": `${files[".gitignore"]}node_modules\n`,
  })
  // Lint asked for the install's file, and a host can't tell in time whether it reads the build's. Written the same, as Nuxt does, it passes.
  assert.equal(ok, where !== "host" || writes === "the same", output)
  if (!ok) assert.match(output, /'lint' uses dist-types from 'install', but 'build' changed it since/)
})
// Whatever a step installs, a build is a build: the error names both, or each deploy ships its own.
const installs = "npm install --no-audit --no-fund --install-links ./dep"
// On your own machine both builds run at once. Two npms in one folder break each other: one reads package.json while the other
// writes it, and that build fails before there is anything to refuse. So each installs into a folder of its own there.
const ownInstall = { host: installs, local: `${installs} --prefix install-" + name + "` }
const setup = `const setup = CI.step("setup", function* () { const w = yield* CI.workspace; return yield* w.exec("${installs}") })\n`
const withInstall: Readonly<Record<string, string>> = {
  "builds that use one install, then a deploy each": `${setup}const make = (name: string) => CI.step("build-" + name, function* () { const w = yield* setup; return yield* w.exec("node build.mjs " + name) })
const A = make("app"), B = make("web")
const release = CI.step("release", function* () { yield* CI.all([A, B]); yield* CI.all([deploy("app", "", A), deploy("web", "", B)]) })\n`,
  "an install, then two builds and a deploy": `${setup}const A = build("app"), B = build("web")
const release = CI.step("release", function* () { yield* setup; yield* CI.all([A, B]); yield* deploy("app", "", A) })\n`,
  ...Object.fromEntries([["both install", "true"], ["only the first installs", 'name === "app"'], ["only the second installs", 'name === "web"']].map(([who, which]) => [`builds of which ${who} in the same command`,
    `const make = (name: string) => CI.step("build-" + name, function* () { const w = yield* CI.workspace; return yield* w.exec((${which} ? "INSTALL && " : "") + "node build.mjs " + name) })
const A = make("app"), B = make("web")
const release = CI.step("release", function* () { yield* CI.all([A, B]); yield* CI.all([deploy("app", "", A), deploy("web", "", B)]) })\n`])),
}
for (const [name, shape] of Object.entries(withInstall)) for (const where of ["host", "local"] as const) test(`${name}: ${where === "host" ? "a host" : "your own machine"}`, { timeout: 60_000 }, t => {
  const { ok, output } = run(t, shape.replace("INSTALL", ownInstall[where]) + workflow("yield* release"), where === "host", {}, { "dep/package.json": '{"name":"dep","version":"1.0.0"}', ".gitignore": `${files[".gitignore"]}node_modules\ninstall-*\n` })
  assert.equal(ok, false, output)
  assert.match(output, where === "host" ? /from 'build-(app|web)', but 'build-(app|web)' (changed|removed) it since/ : /'build-(app|web)' and 'build-(app|web)' both change dist\//)
})

test("a quiet build that nobody waits for may take as long as it needs", { timeout: 60_000 }, t => {
  const { ok, output } = run(t, beside("sleep 5", "Effect.andThen(server, tests)"), true, { EFFECT_CI_TURN_SILENCE_MS: "2000" })
  assert.equal(ok, true, output)
  assert.doesNotMatch(output, /share a folder|printed nothing/)
})
