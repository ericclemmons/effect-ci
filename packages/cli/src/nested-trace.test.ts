import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import test from "node:test"
import { traceBinary } from "@effect-ci/ci/trace"

const bin = fileURLToPath(new URL("effect-ci.ts", import.meta.url))
const ci = fileURLToPath(new URL("../../ci/src/index.ts", import.meta.url))
const tracer = traceBinary()
const vitePlus = realpathSync(fileURLToPath(new URL("../../../examples/vite-plus-cache/app/node_modules/vite-plus", import.meta.url)))

// fspy can't start a trace inside another one (macOS and Linux), so an effect-ci started by a
// traced command runs its commands uncached instead of failing.
test("an effect-ci started by a traced command runs uncached, and says so with -v", { skip: !tracer && "no effect-ci-trace for this platform" }, () => {
  const root = mkdtempSync(join(tmpdir(), "effect-ci-nested-trace-"))
  try {
    mkdirSync(join(root, ".agents"), { recursive: true })
    writeFileSync(join(root, "package.json"), '{"type":"module"}')
    writeFileSync(join(root, "input.txt"), "built")
    writeFileSync(join(root, ".agents/ci.ts"), `import * as CI from ${JSON.stringify(ci)}
export const build = CI.action("build", () => function* () {
  const workspace = yield* (yield* CI.Source).checkout()
  yield* workspace.exec(\`node -e "require('fs').writeFileSync('out.txt', require('fs').readFileSync('input.txt'))"\`)
})
export default CI.workflow("nested", () => build())
`)
    const effectCi = `${JSON.stringify(process.execPath)} ${JSON.stringify(bin)} run build --format=text`
    const traced = (inner: string) => {
      rmSync(join(root, "out.txt"), { force: true })
      const result = spawnSync(tracer!, [join(root, "outer.json"), "sh", "-c", inner], {
        cwd: root, encoding: "utf8", env: { ...process.env, AI_AGENT: "" }, timeout: 120_000,
      })
      assert.equal(result.status, 0, result.stdout + result.stderr)
      assert.equal(readFileSync(join(root, "out.txt"), "utf8"), "built")
      return result.stdout + result.stderr
    }
    const cached = () => existsSync(join(root, ".effect-ci/cache/trace")) &&
      readdirSync(join(root, ".effect-ci/cache/trace")).some(name => /^[0-9a-f]{64}\.json$/.test(name))

    // The environment says a trace is active.
    const marked = traced(`${effectCi} -v`)
    assert.match(marked, /cache skipped: already inside a traced command/)
    assert.doesNotMatch(marked, /already tracked by an outer fspy session/)
    // A cleared environment: the tracer is asked instead.
    const cleared = traced(`env -i PATH="$PATH" HOME="$HOME" ${effectCi} -v`)
    assert.match(cleared, /cache skipped: already inside a traced command/)
    assert.doesNotMatch(cleared, /already tracked by an outer fspy session/)
    // Without -v, it runs quietly.
    assert.doesNotMatch(traced(effectCi), /cache skipped/)
    assert.equal(cached(), false)
  } finally {
    rmSync(root, { force: true, recursive: true })
  }
})

// A command's own script can start a cached `vp run`. On macOS, Vite+ 1.9 and earlier can't spawn its
// task inside our trace ("os error 22"; fixed by voidzero-dev/vite-task#1045): that run's failure
// stands, and the next run runs the command once, untraced. On Linux, fspy's seccomp launcher lets it run.
test("a traced command that starts a cached vp run still runs its task", { skip: !tracer && "no effect-ci-trace for this platform" }, () => {
  const root = mkdtempSync(join(tmpdir(), "effect-ci-nested-vite-plus-"))
  try {
    mkdirSync(join(root, ".agents"), { recursive: true })
    mkdirSync(join(root, "node_modules"))
    symlinkSync(vitePlus, join(root, "node_modules/vite-plus"), "dir")
    // vp by path, not node_modules/.bin/vp: effect-ci doesn't see a Vite+ project, so it traces the command.
    writeFileSync(join(root, "package.json"), JSON.stringify({ name: "nested-vite-plus", private: true, type: "module", scripts: {
      lint: `node -e "require('fs').writeFileSync('linted.txt', 'linted')"`,
      check: `node ${JSON.stringify(join(vitePlus, "bin/vp"))} run --cache lint`,
    } }))
    writeFileSync(join(root, "package-lock.json"), JSON.stringify({ name: "nested-vite-plus", lockfileVersion: 3, packages: { "": { name: "nested-vite-plus" } } }))
    writeFileSync(join(root, ".agents/ci.ts"), `import * as CI from ${JSON.stringify(ci)}
export const check = CI.action("check", () => function* () {
  const workspace = yield* (yield* CI.Source).checkout()
  yield* workspace.exec("npm run check")
})
export default CI.workflow("nested", () => check())
`)
    // No global vp either.
    const path = (process.env.PATH ?? "").split(":").filter(directory => !existsSync(join(directory, "vp"))).join(":")
    const run = () => spawnSync(process.execPath, [bin, "run", "check", "--format=text"], {
      cwd: root, encoding: "utf8", env: { ...process.env, PATH: path, AI_AGENT: "", EFFECT_CI_TRACED: "", FSPY: "" }, timeout: 120_000,
    })
    let result = run()
    const output = result.stdout + result.stderr
    if (/os error 22/.test(output)) {
      assert.notEqual(result.status, 0, output)
      assert.match(output, /not cached \(untraceable\)/)
      result = run()
    }
    assert.equal(result.status, 0, result.stdout + result.stderr)
    assert.equal(readFileSync(join(root, "linted.txt"), "utf8"), "linted")
  } finally {
    rmSync(root, { force: true, recursive: true })
  }
})
