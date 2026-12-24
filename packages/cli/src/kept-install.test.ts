// `npm ci` starts over each time. It is skipped only when everything it read is the same and node_modules is as it
// left it. The real CLI, tracer and npm run in one checkout, with packages from tarballs in it: no network.
import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

const bin = fileURLToPath(new URL("./effect-ci.ts", import.meta.url))
const ci = new URL("../../ci/src/index.ts", import.meta.url).href

/** An npm workspace: `one@1` at the root, `one@2` in packages/a's own node_modules. Its `prepare` script makes gen.txt from src.txt. */
const project = (t: test.TestContext, install = 'const install = CI.workspace') => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "effect-ci-kept-install-"))), root = join(base, "project")
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const at = (path: string) => join(root, path)
  const write = (path: string, text: string) => { mkdirSync(dirname(at(path)), { recursive: true }); writeFileSync(at(path), text) }
  const env = { PATH: process.env.PATH!, HOME: join(base, "home"), CI: "1" } as unknown as NodeJS.ProcessEnv
  const sh = (command: string) => execFileSync("sh", ["-c", command], { cwd: root, env, stdio: ["ignore", "ignore", "pipe"] })
  for (const version of ["1.0.0", "2.0.0", "3.0.0"]) {
    write("package/package.json", JSON.stringify({ name: "one", version })); write("package/index.js", `module.exports = "${version}"\n`)
    sh(`tar czf one-${version}.tgz package && rm -r package`)
  }
  const depends = (path: string, more: object, version: string) => write(join(path, "package.json"), JSON.stringify({ private: true, type: "module", version: "1.0.0", dependencies: { one: `file:${path ? "../../" : ""}one-${version}.tgz` }, ...more }))
  const lock = (version = "1.0.0") => { depends("", { name: "root", workspaces: ["packages/*"], scripts: { prepare: "cat src.txt > gen.txt" } }, version); sh("npm install --package-lock-only --ignore-scripts --offline --no-audit") }
  depends("packages/a", { name: "a" }, "2.0.0"); write("packages/b/package.json", '{"name":"b","version":"1.0.0"}')
  write("src.txt", "source\n"); write(".gitignore", "node_modules\n.effect-ci\ngen.txt\n"); lock()
  write(".agents/ci.ts", `import * as CI from ${JSON.stringify(ci)}\n${install}\nexport default CI.workflow("ci", function* () { yield* install })\n`)
  sh("git init -q -b main && git add -A && git -c user.name=t -c user.email=t@localhost commit -qm x")
  const run = (extra: Record<string, string> = {}) => {
    const { status, stdout, stderr } = spawnSync(process.execPath, [bin, "run", "--format=text", "-v"], { cwd: root, encoding: "utf8", env: { ...env, ...extra } })
    assert.equal(status, 0, stdout + stderr)
    return stdout + stderr
  }
  const installs = (why: RegExp, extra?: Record<string, string>) => {
    const output = run(extra)
    assert.match(output, why); assert.doesNotMatch(output, /⚡ install/, output)
    assert.equal(readFileSync(at("node_modules/one/index.js"), "utf8").trim(), `module.exports = "${readFileSync(at("package.json"), "utf8").match(/one-(\d)/)![1]}.0.0"`)
    assert.equal(readFileSync(at("packages/a/node_modules/one/index.js"), "utf8"), 'module.exports = "2.0.0"\n')
    assert.equal(readFileSync(at("gen.txt"), "utf8"), readFileSync(at("src.txt"), "utf8"))
    skips(extra)
  }
  const skips = (extra?: Record<string, string>) => {
    const stamp = statSync(at("node_modules/one/index.js")).ctimeMs, output = run(extra)
    assert.match(output, /npm ci ⚡ cached/); assert.match(output, /⚡ install\s+reused/)
    assert.equal(statSync(at("node_modules/one/index.js")).ctimeMs, stamp, "npm ran")
  }
  return { base, at, write, lock, run, installs, skips }
}

test("an unchanged `npm ci` is skipped; each change to what it read or left installs again", { timeout: 300_000 }, t => {
  const { base, at, write, lock, installs, skips } = project(t), file = at("node_modules/one/index.js"), nested = at("packages/a/node_modules/one")
  installs(/no previous run/)

  // What it left.
  rmSync(at("node_modules"), { recursive: true }); installs(/'node_modules' changed/)
  rmSync(at("node_modules/one/package.json")); installs(/'node_modules' changed/)
  const { atime, mtime } = statSync(file)
  writeFileSync(file, 'module.exports = "9.0.0"\n'); utimesSync(file, atime, mtime); installs(/'node_modules' changed/)
  write("node_modules/two/index.js", ""); installs(/'node_modules' changed/); assert.equal(existsSync(at("node_modules/two")), false)
  write("node_modules/.bin/two", ""); installs(/'node_modules' changed/)
  // Every folder of a workspace, also one that npm would remove.
  appendFileSync(join(nested, "index.js"), "//"); installs(/'packages\/a\/node_modules' changed/)
  rmSync(nested, { recursive: true }); installs(/'packages\/a\/node_modules' changed/)
  write("packages/b/node_modules/two/index.js", ""); installs(/'packages\/b\/node_modules/); assert.equal(existsSync(at("packages/b/node_modules/two")), false)
  // What it wrote elsewhere.
  rmSync(at("gen.txt")); installs(/'gen.txt' changed/)
  write("gen.txt", "mine\n"); installs(/'gen.txt' changed/)
  // A tool's own folder is no package.
  write("node_modules/.mf/cf.json", "{}"); write("node_modules/.vite/deps/x.js", ""); skips()

  // What it read.
  write("src.txt", "another source\n"); installs(/'src.txt' changed/)
  lock("3.0.0"); installs(/'package(-lock)?.json' changed/)
  write("packages/b/package.json", '{"name":"b","version":"1.0.1"}'); installs(/'packages\/b\/package.json' changed/)
  write(".npmrc", "fund=false\n"); installs(/'.npmrc' changed/)
  installs(/'Node, npm or its settings' changed/, { npm_config_omit: "optional" })
  // Another Node.js first on the PATH.
  mkdirSync(join(base, "bin")); writeFileSync(join(base, "bin/node"), `#!/bin/sh\nexec ${process.execPath} "$@"\n`, { mode: 0o755 })
  installs(/'Node, npm or its settings' changed/, { PATH: `${join(base, "bin")}:${process.env.PATH}` })
})

test("CI.always on an install means always, and an own step that runs `npm ci` is skipped like CI.workspace", { timeout: 120_000 }, t => {
  const body = 'function* () { const source = yield* CI.Source; const w = yield* source.checkout(); return yield* w.exec("npm ci") }'
  const own = project(t, `const install = CI.step("install", ${body})`)
  own.installs(/no previous run/)
  const always = project(t, `const install = CI.step("install", ${body}).pipe(CI.always)`)
  for (let i = 0; i < 2; i++) assert.doesNotMatch(always.run(), /cached|reused/)
})

// Without a ci.ts, a package's scripts are its steps, and the monorepo keeps one record of them all.
test("a script of one package is never another's result, though both have the same name and text", t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "effect-ci-same-script-")))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const env = { PATH: process.env.PATH!, HOME: join(root, "home"), CI: "1" } as unknown as NodeJS.ProcessEnv
  for (const name of ["a", "b"]) {
    mkdirSync(join(root, "packages", name), { recursive: true })
    writeFileSync(join(root, "packages", name, "package.json"), JSON.stringify({ name, scripts: { build: "cat in.txt > out.txt && cat out.txt" } }))
    writeFileSync(join(root, "packages", name, "in.txt"), `made in ${name}\n`)
  }
  writeFileSync(join(root, "package.json"), '{"private":true,"workspaces":["packages/*"]}'); writeFileSync(join(root, ".gitignore"), ".effect-ci\nout.txt\n")
  execFileSync("sh", ["-c", "git init -q -b main && git add -A && git -c user.name=t -c user.email=t@localhost commit -qm x"], { cwd: root })
  const build = (name: string) => {
    const { status, stdout, stderr } = spawnSync(process.execPath, [bin, "run", "build", "--format=text"], { cwd: join(root, "packages", name), encoding: "utf8", env })
    assert.equal(status, 0, stdout + stderr)
    return stdout + stderr
  }
  for (const reused of [false, true]) for (const name of ["a", "b"]) {
    const output = build(name)
    assert.equal(/⚡ build\s+reused/.test(output), reused, output)
    assert.match(output, new RegExp(`made in ${name}`)); assert.doesNotMatch(output, new RegExp(`made in ${name === "a" ? "b" : "a"}`))
    assert.equal(readFileSync(join(root, "packages", name, "out.txt"), "utf8"), `made in ${name}\n`)
  }
})
