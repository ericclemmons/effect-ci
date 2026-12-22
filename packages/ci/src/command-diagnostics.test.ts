import { spawnSync } from "node:child_process"
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import assert from "node:assert/strict"
import test from "node:test"
import { boundedCommandOutput, commandDiagnosticLimit, encodeCommandDiagnostics, decodeCommandDiagnostics, ownExitCode, type CommandDiagnostics } from "./command-diagnostics.ts"
const record = (): CommandDiagnostics => ({ version: 1, stepId: "compile", command: "node check.mjs\n# multiline", cwd: "/workspace",
  exitCode: 7, output: { stdout: "compiler context\n", stderr: "missing export\n", truncated: false } })
test("diagnostics preserve both streams through a message-only boundary and bind the exact context", () => {
  const d = record(), message = encodeCommandDiagnostics(d)!
  assert.deepEqual(decodeCommandDiagnostics(new Error(message).message), d)
  assert.deepEqual(decodeCommandDiagnostics(message, { stepId: d.stepId, command: d.command, cwd: d.cwd }), d)
  for (const expected of [{ stepId: "foreign" }, { command: "different" }, { cwd: "/foreign" }])
    assert.equal(decodeCommandDiagnostics(message, expected), undefined)
  assert.equal(decodeCommandDiagnostics("prefix " + message), undefined)
  assert.equal(decodeCommandDiagnostics(message + "garbage"), undefined)
  assert.equal(decodeCommandDiagnostics(message.replace("Command failed (7)", "Command failed (0)")), undefined)
})
test("UTF8 wire bytes and both tails remain bounded, with explicit truncation", () => {
  for (const value of ["x".repeat(100000), "🔥".repeat(50000), "\u0000".repeat(50000)]) {
    const d = { ...record(), output: boundedCommandOutput(value + "stdout-tail", value + "stderr-tail") }
    const message = encodeCommandDiagnostics(d)!
    assert.ok(new TextEncoder().encode(message).length <= commandDiagnosticLimit)
    const decoded = decodeCommandDiagnostics(message)!
    assert.equal(decoded.output.truncated, true)
    assert.ok(decoded.output.stdout.endsWith("stdout-tail")); assert.ok(decoded.output.stderr.endsWith("stderr-tail"))
  }
})
test("unknown, forged, oversized and accessor values are not command diagnostics", () => {
  let accessed = false
  assert.equal(encodeCommandDiagnostics({ ...record(), get output(): never { accessed = true; throw Error("getter") } }), undefined)
  assert.equal(accessed, false)
  for (const d of [{ ...record(), extra: true }, { ...record(), exitCode: 0 },
    { ...record(), output: { ...record().output, secret: "foreign" } },
    { ...record(), command: "x".repeat(16385) }]) assert.equal(encodeCommandDiagnostics(d as any), undefined)
  for (const value of [null, {}, "unknown host error", "x".repeat(32769)]) assert.equal(decodeCommandDiagnostics(value), undefined)
})
test("a long output keeps the names of what failed further up, and its end", () => {
  const noise = "  ✓ passes\n".repeat(20000)
  const { stderr } = boundedCommandOutput("", `${noise}\u001b[31m FAIL \u001b[39m a.test.ts > adds\nTypeError: x is not a function\n${noise}the end\n`)
  assert.ok(stderr.startsWith(" FAIL  a.test.ts > adds\nTypeError: x is not a function\n  ✓ passes\n"), stderr.slice(0, 200))
  assert.ok(stderr.endsWith("the end\n") && stderr.length <= 8192)
  assert.deepEqual(boundedCommandOutput("ok", " FAIL x"), { stdout: "ok", stderr: " FAIL x", truncated: false })
})
test("a command killed inside effect-ci run is known by its own exit code, 137", t => {
  const project = mkdtempSync(join(tmpdir(), "effect-ci-killed-"))
  t.after(() => rmSync(project, { recursive: true, force: true }))
  assert.equal(spawnSync("git", ["init", "-q", project]).status, 0)
  mkdirSync(join(project, ".agents"))
  writeFileSync(join(project, "package.json"), '{"type":"module"}')
  writeFileSync(join(project, ".agents/ci.ts"), `import * as CI from "@effect-ci/ci"
export const test = CI.step("test", function* () { const source = yield* CI.Source; const workspace = yield* source.checkout(); return yield* workspace.exec("kill -9 $$", { trace: false }) })
export default CI.on(["Push"], test)
`)
  const run = spawnSync(process.execPath, [fileURLToPath(new URL("../../cli/src/hosted.ts", import.meta.url)), "run", "test"], { cwd: project, encoding: "utf8" })
  assert.equal(run.status, 1, run.stderr)
  assert.equal(ownExitCode(run.status, run.stderr), 137, run.stderr)
  assert.equal(ownExitCode(1, "Killed"), 1)
})
