import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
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
    // Each command writes down when it began and ended itself.
    writeFileSync(join(root, "mark.mjs"), `import { appendFileSync } from "node:fs"; const mark = () => appendFileSync("marks", Date.now() + "\\n"); mark(); setTimeout(mark, 500)`)
    writeFileSync(join(root, "package.json"), JSON.stringify({ scripts: { check: `node mark.mjs one && node mark.mjs "$SECRET" && cd . && node mark.mjs three` } }))
    const script = scriptOf(root, root, "npm run check")!
    const child = spawn("npm run check", { cwd: root, shell: true, stdio: "ignore", env: { ...process.env, SECRET: "41234" } }), inside = script.follow(child.pid!)
    const code = await new Promise(resolve => child.on("close", resolve)), found = await inside(code === 0)
    assert.equal(found.file, "package.json")
    assert.deepEqual(found.parts!.map(({ name }) => name), ["node mark.mjs one", `node mark.mjs "$SECRET"`, "cd .", "node mark.mjs three"])
    // On a machine of any speed: each time covers the end of its own command, and none of the one before or after it.
    const marks = readFileSync(join(root, "marks"), "utf8").trim().split("\n").map(Number), timed = found.parts!.filter(({ name }) => name !== "cd ."), said = JSON.stringify({ found, marks })
    timed.forEach(({ start, end }, at) => {
      assert.ok(start! < end! && end! >= marks[2 * at + 1]!, said)
      if (at > 0) assert.ok(start! >= marks[2 * at - 1]! && start! >= timed[at - 1]!.end!, said)
      if (at < 2) assert.ok(start! <= marks[2 * at + 2]!, said)
    })
    assert.equal(found.parts![2]!.start, undefined, "the shell does it itself")
    // The variable's value is in the process's own command line, never here.
    assert.doesNotMatch(JSON.stringify(found), /41234/)
    assert.equal(scriptOf(root, root, "npm ci"), undefined)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test("a command that still looks like its shell, as it has only just been started, isn't taken for the shell", { timeout: 60_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "script-parts-"))
  try {
    const text = "sleep 1 && sleep 0.5"
    writeFileSync(join(root, "package.json"), JSON.stringify({ scripts: { check: text } }))
    // A shell with the script at the end of its line. Its first command is a copy of the shell until the test says go: normally that takes a moment.
    const child = spawn("sh", ["-c", "(: > copied; while [ ! -e go ]; do :; done; exec sleep 1); sleep 0.5; true", text], { cwd: root, stdio: "ignore" })
    while (!existsSync(join(root, "copied"))) await new Promise(resolve => setTimeout(resolve, 10))
    const inside = scriptOf(root, root, "npm run check")!.follow(child.pid!)
    setTimeout(() => writeFileSync(join(root, "go"), ""), 700)
    const code = await new Promise(resolve => child.on("close", resolve)), { parts } = await inside(code === 0)
    assert.deepEqual(parts!.map(({ name, start }) => [name, start !== undefined]), [["sleep 1", true], ["sleep 0.5", true]], JSON.stringify(parts))
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test("where processes can't be seen, the script is shown without times, and nothing waits", { timeout: 20_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "script-parts-"))
  try {
    writeFileSync(join(root, "package.json"), JSON.stringify({ scripts: { check: "a && b" } }))
    // No process has this number.
    const inside = scriptOf(root, root, "npm run check")!.follow(2 ** 30), began = Date.now()
    assert.deepEqual(await inside(true), { text: "a && b", file: "package.json", parts: [{ name: "a" }, { name: "b" }] })
    // It looks for a script's shell for 10 s: not here.
    assert.ok(Date.now() - began < 5000)
  } finally { rmSync(root, { recursive: true, force: true }) }
})
