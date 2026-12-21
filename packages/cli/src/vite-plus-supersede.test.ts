// Package scripts in a Vite+ project, end to end: supersede by inputs, and scripts that only
// start other Vite+ tasks. A real `effect-ci run` on a Git checkout with Vite+ 1.8.
import assert from "node:assert/strict"
import { execFileSync, spawn, spawnSync } from "node:child_process"
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import test from "node:test"
import { localRunEnv } from "../../ci/src/local-run-env.test-support.ts"

const bin = fileURLToPath(new URL("./effect-ci.ts", import.meta.url))
const ci = new URL("../../ci/src/index.ts", import.meta.url).href
const { VP_REMOTE_CACHE: _remote, VP_REMOTE_CACHE_URL: _remoteUrl, ...withoutRemoteCache } = localRunEnv()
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
export default CI.on({ Push: () => CI.all([${Object.keys(scripts).join(", ")}]) })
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
    // What counts is the rerun after the supersede: it runs on the new files, never a replay of the old
    // pass. The superseded attempt may still print its own output first: on a busy machine the cancel
    // lands after it finished (a late supersede), which clears Vite+'s cache before the rerun (#752).
    const rerun = output.slice(output.indexOf(`superseded by ${second}`))
    assert.match(rerun, /checked three/, output)
    assert.doesNotMatch(rerun, /checked two/, output)
    assert.doesNotMatch(rerun, /⚡ cached/, output)
    // The rerun on the new commit is what Vite+ cached: the next run replays it.
    const again = await run(root)
    assert.match(again, /⚡ cached/, again)
    assert.match(again, /checked three/)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test("on a branch, a commit that lands as a Vite+ script finishes never replays its pass for the new files", async () => {
  // The script commits the change itself, right before it exits: Vite+ fingerprints after the run, so
  // it would cache the "two" pass for "three", whether the commit is seen in time to cancel or not.
  const { root, commit } = project({ check: "node check.mjs && node land.mjs" })
  writeFileSync(join(root, "land.mjs"), `import { execFileSync } from "node:child_process"
import { readFileSync, writeFileSync } from "node:fs"
if (readFileSync("src/input.txt", "utf8").trim() === "two") {
  writeFileSync("src/input.txt", "three\\n")
  execFileSync("git", ["-c", "user.email=ci@example.com", "-c", "user.name=CI", "commit", "-qam", "three"])
}`)
  try {
    execFileSync("git", ["-c", "user.email=ci@example.com", "-c", "user.name=CI", "add", "land.mjs"], { cwd: root })
    commit("one")
    await run(root)
    commit("two")
    const output = await run(root)
    assert.match(output, /checked three/, output)
    const again = await run(root)
    assert.match(again, /checked three/, again)
    assert.doesNotMatch(again, /checked two/, again)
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

test("a script that only starts Vite+ tasks is cached through them; one that mixes in other commands is cached whole", async () => {
  const read = (name: string) => `node -e "console.log('${name}', require('fs').readFileSync('src/input.txt', 'utf8').trim())"`
  const { root } = project(
    { lint: "vpr lint:source", both: "vpr lint:source && vp run test:source", mixed: `${read("check")} && vpr lint:source` },
    { "lint:source": read("lint"), "test:source": read("test") })
  try {
    await run(root, ["lint", "both"])
    const again = await run(root, ["lint", "both"])
    assert.doesNotMatch(again, /untraceable|cache disabled/, again)
    // Each task replays: lint once, both twice.
    assert.equal(again.match(/│ \$ .*⚡ cached/g)?.length, 3, again)
    // A script that does more: Vite+ 1.10 and later trace its nested task, so it is cached whole.
    // (Vite+ 1.9 and earlier: one-line reason, in vite-plus-nested.test.ts in @effect-ci/ci.)
    await run(root, ["mixed"])
    const mixed = await run(root, ["mixed"])
    assert.doesNotMatch(mixed, /not cached|untraceable/, mixed)
    // Vite+ runs it as two steps: the command, then the task. Both replay.
    assert.equal(mixed.match(/│ \$ .*⚡ cached/g)?.length, 2, mixed)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

