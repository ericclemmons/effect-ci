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
// Vite+'s remote cache (the Effect CI host sets one) would outlive `vp cache clean` and these temp projects.
const { VP_REMOTE_CACHE: _remote, VP_REMOTE_CACHE_URL: _remoteUrl, ...withoutRemoteCache } = process.env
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
export const build = CI.step("build", function* () {
  const workspace = yield* (yield* CI.Source).checkout()
  yield* workspace.exec(\`node -e "require('fs').writeFileSync('out.txt', require('fs').readFileSync('input.txt'))"\`)
})
export default CI.on({ Push: () => build })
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
    const cached = () => existsSync(join(root, ".effect-ci/cache/node_modules/trace")) &&
      readdirSync(join(root, ".effect-ci/cache/node_modules/trace")).some(name => /^[0-9a-f]{64}\.json$/.test(name))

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
  }})

// Debian 11's glibc is older than the tracer needs, and Alpine has none: the tracer exits before the command starts.
test("where the tracer can't start, each command runs once without it, a run says so once, and nothing is reused", () => {
  const root = mkdtempSync(join(tmpdir(), "effect-ci-no-tracer-"))
  try {
    mkdirSync(join(root, ".agents"), { recursive: true })
    writeFileSync(join(root, "package.json"), '{"type":"module"}')
    writeFileSync(join(root, "tracer"), "#!/no/such/loader\n", { mode: 0o755 })
    writeFileSync(join(root, ".agents/ci.ts"), `import * as CI from ${JSON.stringify(ci)}
export const build = CI.step("build", function* () {
  const workspace = yield* (yield* CI.Source).checkout()
  yield* workspace.exec("echo one >> ran.txt")
  yield* workspace.exec("echo two >> ran.txt")
})
export default CI.on({ Push: () => build })
`)
    for (const runs of [1, 2]) {
      const { status, stdout, stderr } = spawnSync(process.execPath, [bin, "run", "build", "--format=text"], {
        cwd: root, encoding: "utf8", env: { ...process.env, AI_AGENT: "", EFFECT_CI_TRACE: join(root, "tracer") }, timeout: 120_000,
      })
      assert.equal(status, 0, stdout + stderr)
      assert.equal((stdout + stderr).split("not reused: the tracer can't start in this image").length, 2, stdout + stderr)
      assert.equal(readFileSync(join(root, "ran.txt"), "utf8"), "one\ntwo\n".repeat(runs))
    }
  } finally {
    rmSync(root, { force: true, recursive: true })
  }
})

// A command's own script can start a cached `vp run`. The repo's Vite+ (1.10 and later, after
// voidzero-dev/vite-task#1045) starts the task inside our trace, so the command is traced and cached.
// Vite+ 1.9 and earlier can't ("os error 22"): untraceable.oracle.ts covers that path by version.
test("a traced command that starts a cached vp run still runs its task, traced", { skip: !tracer && "no effect-ci-trace for this platform" }, () => {
  const root = mkdtempSync(join(tmpdir(), "effect-ci-nested-vite-plus-"))
  // An empty temporary folder: Vite+ unpacks its native module there on first use, while the trace watches.
  const temporary = mkdtempSync(join(tmpdir(), "effect-ci-first-use-"))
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
export const check = CI.step("check", function* () {
  const workspace = yield* (yield* CI.Source).checkout()
  yield* workspace.exec("npm run check")
})
export default CI.on({ Push: () => check })
`)
    // No global vp either: a folder with one (/usr/local/bin in the host's image) is stood in
    // for by a copy of its links without vp, so npm and node beside it stay on the PATH.
    const path = (process.env.PATH ?? "").split(":").map((directory, index) => {
      if (!existsSync(join(directory, "vp"))) return directory
      const copy = join(root, `.path-${index}`)
      mkdirSync(copy)
      for (const name of readdirSync(directory)) if (!/^vp[rx]?$/.test(name)) symlinkSync(join(directory, name), join(copy, name))
      return copy
    }).join(":")
    const result = spawnSync(process.execPath, [bin, "run", "check", "--format=text", "-v"], {
      cwd: root, encoding: "utf8", env: { ...withoutRemoteCache, PATH: path, AI_AGENT: "", EFFECT_CI_TRACED: "", FSPY: "", TMPDIR: temporary }, timeout: 120_000,
    })
    const output = result.stdout + result.stderr
    assert.equal(result.status, 0, output)
    assert.doesNotMatch(output, /os error 22/)
    assert.doesNotMatch(output, /not cached/)
    assert.equal(readFileSync(join(root, "linted.txt"), "utf8"), "linted")
  } finally {
    for (const folder of [root, temporary]) rmSync(folder, { force: true, recursive: true })
  }
})
