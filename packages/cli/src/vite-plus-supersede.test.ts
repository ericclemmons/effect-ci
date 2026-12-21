// Package scripts in a Vite+ project, end to end: supersede by inputs, and scripts that only
// start other Vite+ tasks. A real `effect-ci run` on a Git checkout with Vite+ 1.8.
import assert from "node:assert/strict"
import { execFileSync, spawn, spawnSync } from "node:child_process"
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import test from "node:test"

const bin = fileURLToPath(new URL("./effect-ci.ts", import.meta.url))
const ci = new URL("../../ci/src/index.ts", import.meta.url).href
const { VP_REMOTE_CACHE: _remote, VP_REMOTE_CACHE_URL: _remoteUrl, ...withoutRemoteCache } = process.env
const env = { ...withoutRemoteCache, AI_AGENT: "", CLAUDECODE: "", EFFECT_CI_REMOTE_URL: "", NO_COLOR: "1" }
const vitePlus = realpathSync(fileURLToPath(new URL("../../../examples/vite-plus-cache/app/node_modules/vite-plus", import.meta.url)))

/** A Vite+ project in Git: `check` reads src/input.txt, waits 2.5 s (Vite+ passes no CHECK_MS), and prints what it read. */
const project = (scripts: Record<string, string>, tasks: Record<string, string> = {}, branch = "feature") => {
  const root = mkdtempSync(join(tmpdir(), "ci-vite-plus-supersede-"))
  mkdirSync(join(root, "node_modules/.bin"), { recursive: true })
  mkdirSync(join(root, "src"))
  mkdirSync(join(root, ".agents"))
  symlinkSync(vitePlus, join(root, "node_modules/vite-plus"), "dir")
  writeFileSync(join(root, "node_modules/.bin/vp"), `#!/bin/sh\nexec node ${JSON.stringify(join(vitePlus, "bin/vp"))} "$@"\n`)
  chmodSync(join(root, "node_modules/.bin/vp"), 0o755)
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "supersede", private: true, type: "module", scripts }))
  writeFileSync(join(root, "vite.config.ts"), `import { defineConfig } from "vite-plus"
export default defineConfig({ run: { tasks: ${JSON.stringify(Object.fromEntries(Object.entries(tasks).map(([name, command]) => [name, { command, cache: true }])))} } })`)
  writeFileSync(join(root, "check.mjs"), `import { readFileSync } from "node:fs"
const text = readFileSync("src/input.txt", "utf8").trim()
console.log("checking " + text)
await new Promise(resolve => setTimeout(resolve, 2500))
console.log("checked " + text)`)
  writeFileSync(join(root, "src/input.txt"), "one\n")
  writeFileSync(join(root, ".gitignore"), "node_modules/\n.effect-ci/\n")
  writeFileSync(join(root, ".agents/ci.ts"), `import * as CI from ${JSON.stringify(ci)}
const checkout = CI.step("checkout", function* () { return yield* (yield* CI.Source).checkout() })
${Object.keys(scripts).map(name => `export const ${name} = CI.step(${JSON.stringify(name)}, function* () { yield* (yield* checkout).exec("npm run ${name}") })`).join("\n")}
export default CI.workflow("supersede", () => CI.all([${Object.keys(scripts).join(", ")}]))
`)
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim()
  git("init", "-q", "-b", "main")
  git("-c", "user.email=ci@example.com", "-c", "user.name=CI", "add", "-A")
  git("-c", "user.email=ci@example.com", "-c", "user.name=CI", "commit", "-qm", "init")
  if (branch !== "main") git("checkout", "-qb", branch)
  const commit = (text: string) => {
    writeFileSync(join(root, "src/input.txt"), `${text}\n`)
    git("-c", "user.email=ci@example.com", "-c", "user.name=CI", "commit", "-qam", text)
    return git("rev-parse", "--short=7", "HEAD")
  }
  return { root, commit }
}

/** `effect-ci run -v`; `during` runs once the check has printed what it read. */
const run = (root: string, args: string[] = [], during?: () => void) => new Promise<string>((resolve, reject) => {
  const child = spawn(process.execPath, [bin, "run", "--format=text", "-v", ...args], { cwd: root, env })
  let output = "", pending = during
  const read = (chunk: Buffer) => {
    output += chunk.toString()
    if (pending && /checking /.test(output)) { const action = pending; pending = undefined; action() }
  }
  child.stdout.on("data", read)
  child.stderr.on("data", read)
  child.once("close", code => code === 0 ? resolve(output) : reject(new Error(`effect-ci exited ${code}:\n${output}`)))
})

test("on a branch, a commit that changes a Vite+ script's input cancels it and reruns it on the new commit", async () => {
  const { root, commit } = project({ check: "node check.mjs" })
  try {
    await run(root)
    commit("two")
    let second = ""
    const output = await run(root, [], () => { second = commit("three") })
    assert.match(output, new RegExp(`npm run check: superseded by ${second}: 'src/input.txt' changed, cancelled and rerunning on ${second}`), output)
    assert.match(output, /checked three/)
    assert.doesNotMatch(output, /checked two/)
    // The rerun on the new commit is what Vite+ cached: the next run replays it.
    const again = await run(root)
    assert.match(again, /⚡ cached/, again)
    assert.match(again, /checked three/)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test("on the protected branch, a Vite+ script runs on, and its pass never counts for the commit that changed its input", async () => {
  const { root, commit } = project({ check: "node check.mjs" }, {}, "main")
  try {
    await run(root)
    commit("two")
    let second = ""
    const output = await run(root, [], () => { second = commit("three") })
    assert.doesNotMatch(output, /superseded/)
    assert.match(output, new RegExp(`npm run check: passed on [0-9a-f]{7}; ${second} changed 'src/input.txt', so ${second} needs its own run`), output)
    // Vite+ fingerprints inputs after the run: without help it would replay "checked two" for commit three.
    const next = await run(root)
    assert.doesNotMatch(next, /⚡ cached/, next)
    assert.match(next, /checked three/)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test("a script that only starts Vite+ tasks is cached through them; any other says why it isn't, once", async () => {
  const read = (name: string) => `node -e "console.log('${name}', require('fs').readFileSync('src/input.txt', 'utf8').trim())"`
  const { root } = project(
    { lint: "vpr lint:source", both: "vpr lint:source && vp run test:source", mixed: "node -e 0 && vpr lint:source" },
    { "lint:source": read("lint"), "test:source": read("test") })
  try {
    await run(root, ["lint", "both"])
    const again = await run(root, ["lint", "both"])
    assert.doesNotMatch(again, /untraceable|cache disabled/, again)
    // Each task replays: lint once, both twice.
    assert.equal(again.match(/│ \$ .*⚡ cached/g)?.length, 3, again)
    // A script that does more: it runs uncached, and the reason is one line at the default level, and in JSON.
    const text = spawnSync(process.execPath, [bin, "run", "mixed", "--format=text"], { cwd: root, encoding: "utf8", env, timeout: 60000 })
    assert.equal(text.status, 0, text.stderr)
    const reasons = `${text.stdout}${text.stderr}`.split("\n").filter(line => /not cached/.test(line))
    assert.equal(reasons.length, 1, text.stdout + text.stderr)
    assert.match(reasons[0]!, /\[mixed\] npm run mixed: not cached: its script starts a cached Vite\+ task inside another command, which Vite\+ 1\.8\.0 can't trace \(1\.10 can\); call the task directly, as `vpr lint:source`/)
    const json = JSON.parse(spawnSync(process.execPath, [bin, "run", "mixed", "--format=json"], { cwd: root, encoding: "utf8", env, timeout: 60000 }).stdout)
    assert.ok(json.logs?.some((log: { step: string; message: string }) => log.step === "mixed" && /not cached: its script starts/.test(log.message)), JSON.stringify(json.logs))
  } finally { rmSync(root, { recursive: true, force: true }) }
})

