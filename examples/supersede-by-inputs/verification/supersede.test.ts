// Runs the example end to end: a real `effect-ci run -v` on a Git checkout, with a second commit
// pushed while both checks run. No host, no network.
import assert from "node:assert/strict"
import { execFileSync, spawn } from "node:child_process"
import { cpSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

const example = fileURLToPath(new URL("..", import.meta.url))
const cli = fileURLToPath(new URL("../../../packages/cli/src/effect-ci.ts", import.meta.url))

const checkout = (branch: string) => {
  const directory = mkdtempSync(join(tmpdir(), "effect-ci-supersede-"))
  for (const path of [".agents", "a", "b", "check.mjs"]) cpSync(join(example, path), join(directory, path), { recursive: true })
  const git = (...args: string[]) => execFileSync("git", args, { cwd: directory, encoding: "utf8" }).trim()
  git("init", "-q", "-b", "main")
  git("config", "user.email", "ci@example.com")
  git("config", "user.name", "CI")
  git("add", "-A")
  git("commit", "-qm", "example")
  if (branch !== "main") git("checkout", "-qb", branch)
  const commit = (message: string, changes: Record<string, string>) => {
    for (const [path, text] of Object.entries(changes)) writeFileSync(join(directory, path), `${text}\n`)
    git("commit", "-qam", message)
    return git("rev-parse", "--short=7", "HEAD")
  }
  return { directory, commit }
}

/** `effect-ci run -v`; `during` runs once both checks have started. */
const run = (directory: string, during?: () => void) => new Promise<string>((resolve, reject) => {
  const child = spawn(process.execPath, [cli, "run", "--format=text", "-v"], {
    cwd: directory, env: { ...process.env, AI_AGENT: "", EFFECT_CI_REMOTE_URL: "", CHECK_SECONDS: during ? "3" : "0" },
  })
  let output = ""
  let pending = during
  const read = (chunk: Buffer) => {
    output += chunk.toString()
    if (pending && output.includes("checking a/") && output.includes("checking b/")) {
      const action = pending
      pending = undefined
      action()
    }
  }
  child.stdout.on("data", read)
  child.stderr.on("data", read)
  child.once("error", reject)
  child.once("close", code => code === 0 ? resolve(output) : reject(new Error(`effect-ci exited ${code}:\n${output}`)))
})

// A command's output line, without its `  <step> │ ` gutter.
const lines = (output: string, pattern: RegExp) => output.split("\n").map(line => line.replace(/^  \S+\s*│ /, "")).filter(line => pattern.test(line))

test("on a branch, a new commit cancels only the check whose traced inputs changed", async () => {
  const { directory, commit } = checkout("feature")
  try {
    // A first run records what each check reads.
    await run(directory)
    commit("commit 1", { "a/input.txt": "two", "b/input.txt": "two" })
    let second = ""
    const output = await run(directory, () => { second = commit("commit 2", { "a/input.txt": "three" }) })
    console.log(output)
    // A is cancelled and reruns on commit 2.
    assert.match(output, new RegExp(`\\[check-a\\] node check.mjs a: superseded by ${second}: 'a/input.txt' changed, cancelled and rerunning on ${second}`))
    assert.equal(lines(output, /^checking a\/$/).length, 2)
    assert.deepEqual(lines(output, /^checked a\//), ["checked a/input.txt: three"])
    // B keeps running, once, and its result counts for commit 2.
    assert.match(output, new RegExp(`\\[check-b\\] node check.mjs b: ${second} landed on feature, inputs unchanged: keeps running for ${second}`))
    assert.match(output, new RegExp(`\\[check-b\\] node check.mjs b: passed on [0-9a-f]{7}, counts for ${second}: inputs unchanged`))
    assert.deepEqual(lines(output, /^checking b\/$/), ["checking b/"])
    assert.deepEqual(lines(output, /^checked b\//), ["checked b/input.txt: two"])
    assert.match(output, /✓ check-a/)
    assert.match(output, /✓ check-b/)
    // Both results are kept by their inputs: the next run of commit 2 replays them.
    const again = await run(directory)
    assert.match(again, /check-a\] node check.mjs a ⚡ cached/)
    assert.match(again, /check-b\] node check.mjs b ⚡ cached/)
  } finally {
    rmSync(directory, { force: true, recursive: true })
  }
})

test("a check that reads through a link is cancelled when a commit changes what it leads to", async () => {
  const { directory, commit } = checkout("feature")
  try {
    renameSync(join(directory, "a"), join(directory, "shared"))
    symlinkSync("shared", join(directory, "a"))
    execFileSync("git", ["add", "-A"], { cwd: directory })
    commit("link", {})
    await run(directory)
    commit("commit 1", { "shared/input.txt": "two", "b/input.txt": "two" })
    let second = ""
    const output = await run(directory, () => { second = commit("commit 2", { "shared/input.txt": "three" }) })
    assert.match(output, new RegExp(`\\[check-a\\] node check.mjs a: superseded by ${second}: 'shared/input.txt' changed, cancelled and rerunning on ${second}`))
    assert.deepEqual(lines(output, /^checked a\//), ["checked a/input.txt: three"])
    assert.match(output, new RegExp(`\\[check-b\\] node check.mjs b: passed on [0-9a-f]{7}, counts for ${second}: inputs unchanged`))
  } finally {
    rmSync(directory, { force: true, recursive: true })
  }
})

test("on the protected default branch, a new commit never cancels a running check", async () => {
  const { directory, commit } = checkout("main")
  try {
    await run(directory)
    commit("commit 1", { "a/input.txt": "two", "b/input.txt": "two" })
    let second = ""
    const output = await run(directory, () => { second = commit("commit 2", { "a/input.txt": "three" }) })
    console.log(output)
    assert.doesNotMatch(output, /superseded/)
    assert.match(output, new RegExp(`\\[check-a\\] node check.mjs a: ${second} landed on main, the protected branch: never cancelled`))
    assert.match(output, new RegExp(`\\[check-b\\] node check.mjs b: ${second} landed on main, the protected branch: never cancelled`))
    assert.equal(lines(output, /^checking a\/$/).length, 1)
    assert.equal(lines(output, /^checking b\/$/).length, 1)
    // Commit 1 gets its verdict. A's result doesn't count for commit 2, which changed what it read.
    assert.match(output, new RegExp(`\\[check-a\\] node check.mjs a: passed on [0-9a-f]{7}; ${second} changed 'a/input.txt', so ${second} needs its own run`))
    assert.match(output, /✓ check-a/)
    assert.match(output, /✓ check-b/)
  } finally {
    rmSync(directory, { force: true, recursive: true })
  }
})
