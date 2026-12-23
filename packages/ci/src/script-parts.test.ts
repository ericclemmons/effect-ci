import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { commandsOf, partsOf, scriptOf } from "./script-parts.ts"

const named = (script: string) => commandsOf(script)?.map(({ text }) => text)

test("a script is its commands one after the other, or nothing is said about them", () => {
  assert.deepEqual(named(`FOO="a && b" tsc -b && node -e 'x; y' ; cd dist || true`), [`FOO="a && b" tsc -b`, `node -e 'x; y'`, "cd dist", "true"])
  assert.deepEqual(named("a;"), ["a"])
  for (const other of ["a | b", "a & b", "(a && b)", "if a; then b; fi", "a $(b) && c", "a \"`b`\"", "a 'b", "a && exec b", "a\nb", "a > file && b"]) assert.equal(named(other), undefined, other)
})

test("each command gets the time of its own process, or none", () => {
  const ran = (line: string, start: number) => ({ lines: ["sh -c all of it", line], start, end: start + 1 })
  const times = (script: string, lines: ReadonlyArray<string>, oneEach: boolean) => partsOf(commandsOf(script)!, lines.map(ran), oneEach).map(({ start }) => start)
  // All were seen: no name is needed.
  assert.deepEqual(times("rm -rf $OUT && cd . && tsc -b", ["(rm)", "whatever"], true), [0, undefined, 1])
  // One was too short to be seen.
  assert.deepEqual(times("rm -rf dist && tsc -b && vp build", ["node /x/bin/tsc -b", "node /x/vite-plus-core/vite.js build"], true), [undefined, 0, 1])
  // Two that look the same, and only one seen: neither says which.
  assert.deepEqual(times("tsc && x && tsc", ["node /x/bin/tsc"], true), [undefined, undefined, undefined])
  // It failed, so the rest never started.
  assert.deepEqual(times("tsc -b && vp build", ["node /x/bin/tsc -b"], false), [0, undefined])
})

test("a script's commands are timed from outside, under the names the script gives them", { timeout: 60_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "script-parts-"))
  try {
    writeFileSync(join(root, "package.json"), JSON.stringify({ scripts: { check: `sleep 0.6 && sleep "$LONG" && cd . && sleep 0.3` } }))
    const script = scriptOf(root, root, "npm run check")!
    const child = spawn("npm run check", { cwd: root, shell: true, stdio: "ignore", env: { ...process.env, LONG: "0.41234" } }), inside = script.follow(child.pid!)
    const code = await new Promise(resolve => child.on("close", resolve)), found = await inside(code === 0)
    assert.equal(found.file, "package.json")
    assert.deepEqual(found.parts!.map(({ name }) => name), ["sleep 0.6", `sleep "$LONG"`, "cd .", "sleep 0.3"])
    const [first, second, shell, last] = found.parts!.map(({ start, end }) => start === undefined ? undefined : end! - start)
    assert.ok(first! > 300 && first! < 900 && second! > 300 && second! < 700 && shell === undefined && last! > 200 && last! < 600, JSON.stringify(found))
    // The variable's value is in the process's own command line, never here.
    assert.doesNotMatch(JSON.stringify(found), /41234/)
    assert.equal(scriptOf(root, root, "npm ci"), undefined)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test("where processes can't be seen, the script is shown without times, and nothing waits", { timeout: 20_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "script-parts-"))
  try {
    writeFileSync(join(root, "package.json"), JSON.stringify({ scripts: { check: "a && b" } }))
    // No process has this number.
    const inside = scriptOf(root, root, "npm run check")!.follow(2 ** 30), began = Date.now()
    assert.deepEqual(await inside(true), { text: "a && b", file: "package.json", parts: [{ name: "a" }, { name: "b" }] })
    assert.ok(Date.now() - began < 1000)
  } finally { rmSync(root, { recursive: true, force: true }) }
})
