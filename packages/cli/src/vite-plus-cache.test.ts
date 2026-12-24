import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import test from "node:test"
import { parseRunPlan, reusedTasks } from "../../ci/src/vite-plus.ts"

const bin = fileURLToPath(new URL("./effect-ci.ts", import.meta.url))
const ci = new URL("../../ci/src/index.ts", import.meta.url).href
// Vite+'s remote cache (the Effect CI host sets one) would outlive `vp cache clean`: this test is about the local one.
const { VP_REMOTE_CACHE: _remote, VP_REMOTE_CACHE_URL: _remoteUrl, ...withoutRemoteCache } = process.env
const vitePlus = realpathSync(fileURLToPath(new URL("../../../examples/vite-plus-cache/app/node_modules/vite-plus", import.meta.url)))

// TypeScript 7.0's `tsc` on macOS reads files Vite+ can't see (voidzero-dev/vite-task#587), so its
// cached run records no inputs. This stands in for it: a build tool outside the project, which Vite+
// doesn't trace, that first reads nothing and, once "upgraded", reads src/input.txt.
test("an untraced cached run is never replayed, and vp cache clean caches the traced tool again", () => {
  const root = mkdtempSync(join(tmpdir(), "ci-vite-plus-untraced-"))
  const tool = mkdtempSync(join(tmpdir(), "ci-vite-plus-tool-"))
  try {
    mkdirSync(join(root, "node_modules/.bin"), { recursive: true })
    mkdirSync(join(root, "src"))
    symlinkSync(vitePlus, join(root, "node_modules/vite-plus"), "dir")
    // The project's own vp, which effect-ci prefers over a global one.
    writeFileSync(join(root, "node_modules/.bin/vp"), `#!/bin/sh\nexec node ${JSON.stringify(join(vitePlus, "bin/vp"))} "$@"\n`)
    chmodSync(join(root, "node_modules/.bin/vp"), 0o755)
    writeFileSync(join(root, "package.json"), JSON.stringify({ name: "untraced", private: true, type: "module",
      scripts: { build: `node ${join(tool, "build.cjs")}` } }))
    writeFileSync(join(root, "package-lock.json"), JSON.stringify({ name: "untraced", lockfileVersion: 3,
      packages: { "": { name: "untraced" } } }))
    // No install step: npm would prune the linked vite-plus.
    mkdirSync(join(root, ".agents"), { recursive: true })
    writeFileSync(join(root, ".agents/ci.ts"), `import * as CI from ${JSON.stringify(ci)}
const checkout = CI.step("checkout", function* () {
  const source = yield* CI.Source
  return yield* source.checkout()
})
export const build = CI.step("build", function* () {
  const workspace = yield* checkout
  yield* workspace.exec("npm run build")
})
export default CI.on({ Push: () => build })
`)
    writeFileSync(join(root, "src/input.txt"), "traced")
    writeFileSync(join(tool, "build.cjs"), `require("fs").writeFileSync("out.txt", "untraced")`)

    const run = () => {
      const result = spawnSync(process.execPath, [bin, "run", "build", "--format=text"], {
        cwd: root, encoding: "utf8", env: { ...withoutRemoteCache, AI_AGENT: "" }, timeout: 120_000,
      })
      assert.equal(result.status, 0, result.stdout + result.stderr)
      return result.stdout + result.stderr
    }

    run()
    // A hit that read nothing can't be trusted: it runs, uncached, and says how to recover.
    const untraced = run()
    assert.match(untraced, /read no project files, so running without the cache/)
    assert.match(untraced, /run `vp cache clean` once/)
    // The upgrade. Vite+ sees no change to the cached run, so only running it uncached picks this up.
    writeFileSync(join(tool, "build.cjs"), `const fs = require("fs"); fs.writeFileSync("out.txt", fs.readFileSync("src/input.txt", "utf8"))`)
    assert.match(run(), /read no project files, so running without the cache/)
    assert.equal(readFileSync(join(root, "out.txt"), "utf8"), "traced")
    // What the warning says to do. A --no-cache run records nothing, so the untraced run stays until then.
    const clean = spawnSync(join(root, "node_modules/.bin/vp"), ["cache", "clean"], { cwd: root, encoding: "utf8", env: withoutRemoteCache })
    assert.equal(clean.status, 0, clean.stdout + clean.stderr)
    assert.doesNotMatch(run(), /read no project files/)
    rmSync(join(root, "out.txt"))
    const hit = run()
    assert.match(hit, /⚡ cached/)
    assert.doesNotMatch(hit, /read no project files/)
    assert.equal(readFileSync(join(root, "out.txt"), "utf8"), "traced")
    writeFileSync(join(root, "src/input.txt"), "changed")
    assert.match(run(), /cache miss: .src\/input.txt. modified/)
    assert.equal(readFileSync(join(root, "out.txt"), "utf8"), "changed")
  } finally {
    rmSync(root, { recursive: true, force: true })
    rmSync(tool, { recursive: true, force: true })
  }
})

test("a run plan after a vp banner still parses, and garbage names what it got", () => {
  const plan = parseRunPlan(`VITE+ - The Unified Toolchain for the Web\n\n{"version":1,"plan":{}}`)
  assert.deepEqual(plan.plan, {})
  assert.throws(() => parseRunPlan("VITE+ v0.1.11\nnot a plan"), /JSON run plan.*VITE\+ v0\.1\.11/)
})

test("a task in a folder with a space in its name is counted by its own line, not by one it starts", () => {
  const one = { commands: 1, tasks: 1 }, inner = "~/plain$ node u.mjs ◉ cache hit, replaying\nu\n"
  assert.equal(reusedTasks("~/my apps/a$ node t.mjs ◉ cache hit, replaying\n1\n", one), 1)
  assert.equal(reusedTasks(`~/my apps/a$ node t.mjs ○ cache miss: 'my apps/a/x.txt' modified, executing\n2\n${inner}`, one), 0)
})

test("the summary says which scripts Vite+ reused, and how many tasks of a script that starts several", () => {
  const root = mkdtempSync(join(tmpdir(), "ci-vite-plus-summary-"))
  try {
    mkdirSync(join(root, "node_modules/.bin"), { recursive: true })
    symlinkSync(vitePlus, join(root, "node_modules/vite-plus"), "dir")
    writeFileSync(join(root, "node_modules/.bin/vp"), `#!/bin/sh\nexec node ${JSON.stringify(join(vitePlus, "bin/vp"))} "$@"\n`)
    chmodSync(join(root, "node_modules/.bin/vp"), 0o755)
    const print = (file: string) => `node -e "console.log(require('fs').readFileSync('${file}','utf8'))"`
    writeFileSync(join(root, "package.json"), JSON.stringify({ name: "summary", private: true, type: "module",
      scripts: { one: print("one.txt"), two: print("two.txt"), both: "vp run one && vp run two", starts: "node starts.mjs" } }))
    // Its own `vp run`, whose words are in its output too.
    writeFileSync(join(root, "starts.mjs"), `import { readFileSync } from "node:fs"; import { spawnSync } from "node:child_process"
console.log(readFileSync("starts.txt", "utf8")); spawnSync("node_modules/.bin/vp", ["run", "--cache", "one"], { stdio: "inherit" })`)
    mkdirSync(join(root, ".agents"))
    // No install step: npm would prune the linked vite-plus.
    writeFileSync(join(root, ".agents/ci.ts"), `import * as CI from ${JSON.stringify(ci)}
const script = (name: string) => CI.step(name, function* () { yield* CI.Workspace.local(${JSON.stringify(root)}).exec("npm run " + name) })
export const one = script("one"), two = script("two"), both = script("both"), starts = script("starts")
export const plain = CI.step("plain", function* () {
  const workspace = CI.Workspace.local(${JSON.stringify(root)})
  yield* workspace.exec("npm run one")
  yield* workspace.exec("date", { trace: false })
})
export default CI.on({ Push: () => CI.all([one, two]) })
`)
    for (const name of ["one", "two", "starts"]) writeFileSync(join(root, `${name}.txt`), name)
    const run = (...args: ReadonlyArray<string>) => {
      const result = spawnSync(process.execPath, [bin, "run", ...args, "--format=text"], {
        cwd: root, encoding: "utf8", env: { ...withoutRemoteCache, AI_AGENT: "" }, timeout: 120_000,
      })
      assert.equal(result.status, 0, result.stdout + result.stderr)
      const reused = [...result.stdout.matchAll(/^ {2}⚡ (\w+) +reused\b/gm)].map(([, step]) => step).join(", "), [, some] = /(\d of \d tasks reused)/.exec(result.stdout) ?? []
      // The line at each step's end says the same as the summary: reused only when all of it was.
      assert.equal([...result.stdout.matchAll(/^⚡ (\w+) {2}reused$/gm)].map(([, step]) => step).sort().join(", "), reused, result.stdout)
      return reused || (some ?? "none")
    }
    assert.deepEqual(run("one"), "none")
    assert.deepEqual(run("one"), "one")
    assert.deepEqual(run("both"), "1 of 2 tasks reused")
    assert.deepEqual(run("one", "two"), "one, two")
    assert.deepEqual(run("both"), "both")
    // Its other command ran, so the step wasn't reused.
    assert.deepEqual(run("plain"), "1 of 1 tasks reused")
    assert.deepEqual(run("one", "--force"), "none")
    assert.deepEqual([run("starts"), run("starts")], ["none", "starts"])
    // It ran, and only what it started was cached.
    writeFileSync(join(root, "starts.txt"), "changed")
    assert.deepEqual([run("starts"), run("starts")], ["none", "starts"])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
