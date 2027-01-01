// `ci run` output, end to end: a real workflow in a temp project, run by the real CLI.
import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import test from "node:test"

const ci = fileURLToPath(new URL("../../ci/src/index.ts", import.meta.url))
const bin = fileURLToPath(new URL("./effect-ci.ts", import.meta.url))

// lint and test run at once; test prints a line, waits, then prints another; build fails or passes.
const project = (build = "node -e \"console.log('built')\"") => {
  const root = mkdtempSync(join(tmpdir(), "effect-ci-run-output-"))
  writeFileSync(join(root, "slow.mjs"), "console.log('first'); setTimeout(() => console.log('second'), 1500)")
  writeFileSync(join(root, "workflow.ts"), `import * as CI from ${JSON.stringify(ci)}
    import * as Effect from "effect/Effect"
    const checkout = CI.step("checkout", function* () { return yield* (yield* CI.Source).checkout() })
    const lint = CI.step("lint", function* () { yield* (yield* checkout).exec("node -e \\"console.log('lint ok')\\"") })
    const test = CI.step("test", function* () { yield* (yield* checkout).exec("node slow.mjs") })
    const build = CI.always(CI.step("build", function* () {
      yield* Effect.all([lint, test], { concurrency: "unbounded" })
      yield* (yield* checkout).exec(${JSON.stringify(build)})
    }))
    export default CI.workflow("output", () => build)`)
  return root
}

const env = { ...process.env, AI_AGENT: "", CLAUDECODE: "", EFFECT_CI_REMOTE_URL: "", NO_COLOR: "1" }

/** Each stdout line with the milliseconds since the CLI started. */
const timedRun = (root: string, ...args: string[]) => new Promise<{ lines: Array<{ at: number; text: string }>; code: number | null }>(resolve => {
  const started = Date.now(), lines: Array<{ at: number; text: string }> = []
  const child = spawn(process.execPath, [bin, "run", "--workflow", join(root, "workflow.ts"), "--format=text", ...args],
    { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] })
  let partial = ""
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    partial += chunk
    const parts = partial.split("\n")
    partial = parts.pop()!
    for (const text of parts) lines.push({ at: Date.now() - started, text })
  })
  child.on("close", code => resolve({ lines, code }))
})

test("ci run streams a header per command, prefixed live output and a footer with the duration", async () => {
  const root = project()
  try {
    const { lines, code } = await timedRun(root)
    const text = lines.map(line => line.text)
    assert.equal(code, 0, text.join("\n"))
    // What they run on comes first, once: the Node.js a command finds, not the CLI's own.
    const on = text.filter(line => line.startsWith("on "))
    assert.equal(on.length, 1, text.join("\n"))
    assert.match(on[0]!, /^on Node\.js \d+\.\d+\.\d+ · \S.* (arm64|x64) · \d+ CPUs? · \d+ GB$/)
    assert.ok(text.indexOf(on[0]!) < text.findIndex(line => line.startsWith("▸ ")), text.join("\n"))
    // The check and the command underneath it.
    assert.ok(text.includes("▸ test  $ node slow.mjs"), text.join("\n"))
    assert.ok(text.includes("▸ build  $ node -e \"console.log('built')\""), text.join("\n"))
    // Output stays readable while lint and test run at once: each line names its step.
    assert.ok(text.includes("  test │ first"), text.join("\n"))
    assert.ok(text.includes("  lint │ lint ok"), text.join("\n"))
    // Live: test's first line arrives well before its second.
    const first = lines.find(line => line.text === "  test │ first")!, second = lines.find(line => line.text === "  test │ second")!
    assert.ok(second.at - first.at >= 1000, `first at ${first.at}ms, second at ${second.at}ms`)
    // A footer: result and duration.
    assert.match(text.find(line => line.startsWith("✓ test"))!, /^✓ test  \d+(\.\d)?s$/)
    // Steps with no command of their own (checkout) stay quiet.
    assert.ok(!text.some(line => line.startsWith("▸ checkout")), text.join("\n"))
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test("a reused step says so, and a failed step's footer says failed", async () => {
  const root = project("node -e \"process.exit(3)\"")
  try {
    await timedRun(root)
    const { lines, code } = await timedRun(root)
    const text = lines.map(line => line.text)
    assert.notEqual(code, 0)
    assert.ok(text.some(line => /^⚡ (lint|test)  reused$/.test(line)), text.join("\n"))
    assert.ok(text.some(line => /^× build  \d+(\.\d)?s  failed$/.test(line)), text.join("\n"))
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test("agent JSON keeps each step's duration", () => {
  const root = project()
  try {
    const result = spawnSync(process.execPath, [bin, "run", "--workflow", join(root, "workflow.ts"), "--format=json"],
      { cwd: root, encoding: "utf8", timeout: 30000, env })
    assert.equal(result.status, 0, result.stderr)
    const output = JSON.parse(result.stdout)
    const test = output.steps.find((node: { id: string }) => node.id === "test")
    assert.equal(typeof test.durationMs, "number")
    assert.ok(test.durationMs >= 1400, `test took ${test.durationMs}ms`)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test("effect-ci's own state never shows in a project's directory listings", async () => {
  const root = project()
  try {
    await timedRun(root)
    // .effect-ci/cache lists only what is always there; per-run records live under its node_modules,
    // which every tool (Vitest, oxlint, tsc, Vite+) skips, so a new record is never a new input.
    assert.ok(existsSync(join(root, ".effect-ci/cache/node_modules")))
    assert.deepEqual(readdirSync(join(root, ".effect-ci/cache")).sort(), [".gitignore", "node_modules"])
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test("a run whose event no workflow handles passes and says nothing ran", () => {
  const root = mkdtempSync(join(tmpdir(), "effect-ci-nothing-ran-"))
  try {
    writeFileSync(join(root, "workflow.ts"), `import * as CI from ${JSON.stringify(ci)}
      import * as Effect from "effect/Effect"
      const hello = CI.step("hello", function* () {})
      export default CI.on({ Push: () => hello, PullRequest: Effect.void })`)
    const run = (event: string, command: string, format: string) => {
      const result = spawnSync(process.execPath, [bin, command, "--workflow", join(root, "workflow.ts"), `--format=${format}`],
        { cwd: root, env: { ...env, EFFECT_CI_EVENT: event }, encoding: "utf8" })
      assert.equal(result.status, 0, result.stderr)
      return result.stdout
    }
    assert.match(run("workflow_dispatch", "run", "text"), /^Nothing ran: no workflow handles workflow_dispatch\.$/m)
    assert.match(run("workflow_dispatch", "plan", "text"), /^Nothing to run: no workflow handles workflow_dispatch\.$/m)
    assert.deepEqual(JSON.parse(run("workflow_dispatch", "run", "json")).nothingRan,
      { event: "workflow_dispatch", handled: ["Push", "PullRequest"] })
    // Handled events never say it, even when the handler chooses to do nothing.
    for (const event of ["push", "pull_request"]) {
      assert.doesNotMatch(run(event, "run", "text"), /Nothing ran/)
      assert.equal(JSON.parse(run(event, "run", "json")).nothingRan, undefined)
    }
  } finally { rmSync(root, { recursive: true, force: true }) }
})
