// Runs the example end to end: a real `effect-ci run` on a Git checkout, twice, the second time
// from a fresh checkout that kept only effect-ci's cache. No host, no network.
import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { traceBinary } from "@effect-ci/ci/trace"

const repository = fileURLToPath(new URL("../../..", import.meta.url))
const example = fileURLToPath(new URL("..", import.meta.url))
const cli = fileURLToPath(new URL("../../../packages/cli/src/effect-ci.ts", import.meta.url))
const noTracer = !traceBinary() && "no effect-ci-trace for this platform"

const checkout = () => {
  // Bun lists every folder above the project, and the shared temporary folder changes all the time.
  const quiet = join(repository, ".effect-ci/cache/tmp")
  mkdirSync(quiet, { recursive: true })
  const directory = mkdtempSync(join(quiet, "effect-ci-traced-cache-"))
  for (const path of [".agents", "src", "build.mjs", "bunfig.toml"]) cpSync(join(example, path), join(directory, path), { recursive: true })
  const git = (...args: string[]) => execFileSync("git", args, { cwd: directory, encoding: "utf8" }).trim()
  git("init", "-q", "-b", "main")
  git("config", "user.email", "ci@example.com")
  git("config", "user.name", "CI")
  git("add", "-A")
  git("commit", "-qm", "example")
  return {
    directory,
    // What a CI runner starts from: the commit, and nothing else but effect-ci's restored cache.
    fresh: () => git("clean", "-qfdx", "-e", ".effect-ci"),
  }
}

/** `effect-ci run <action> -v`. */
const run = (directory: string, action: string) => {
  const result = spawnSync(process.execPath, [cli, "run", action, "--format=text", "-v"], {
    cwd: directory, encoding: "utf8", env: { ...process.env, AI_AGENT: "", EFFECT_CI_REMOTE_URL: "" },
  })
  const output = result.stdout + result.stderr
  assert.equal(result.status, 0, output)
  return output
}

test("a folder the build makes is its output: a fresh checkout hits, and gets the folder back", { skip: noTracer }, () => {
  const { directory, fresh } = checkout()
  try {
    const first = run(directory, "build")
    assert.match(first, /\[build\] cache miss, no previous run/)
    assert.doesNotMatch(first, /not cached/)
    fresh()
    assert.equal(existsSync(join(directory, "out")), false)

    const second = run(directory, "build")
    console.log(second)
    assert.match(second, /node build.mjs ⚡ cached/)
    assert.match(second, /built out\/greeting.txt/)
    assert.equal(readFileSync(join(directory, "out/greeting.txt"), "utf8"), "HELLO\n")
    assert.ok(existsSync(join(directory, "out/logs")), "the empty folder comes back too")

    // Its real input still counts.
    writeFileSync(join(directory, "src/greeting.txt"), "hi\n")
    assert.match(run(directory, "build"), /\[build\] cache miss, 'src\/greeting.txt' changed/)
  } finally {
    rmSync(directory, { force: true, recursive: true })
  }
})

const noBun = spawnSync("bun", ["--version"]).status !== 0 && "no bun on PATH"

test("bun test reruns when a module it imports changes", { skip: noTracer || noBun }, () => {
  const { directory, fresh } = checkout()
  try {
    assert.match(run(directory, "test"), /\[test\] cache miss, no previous run/)
    fresh()
    assert.match(run(directory, "test"), /bun test ⚡ cached/)
    // Only Bun's module loader reads src/greeting.ts.
    writeFileSync(join(directory, "src/greeting.ts"), "export const greeting = (name: string) => `hello there, ${name}`\n")
    const changed = run(directory, "test")
    console.log(changed)
    assert.match(changed, /\[test\] cache miss, 'src\/greeting.ts' changed/)
  } finally {
    rmSync(directory, { force: true, recursive: true })
  }
})
