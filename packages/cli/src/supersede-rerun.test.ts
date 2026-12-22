// A traced check that ran on, then read a file the new commit changed, reruns on that commit.
// That rerun is the check's result: the next run replays it instead of running it once more.
import assert from "node:assert/strict"
import { execFileSync, spawn } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import test from "node:test"
import { traceBinary } from "@effect-ci/ci/trace"
import { localRunEnv } from "../../ci/src/local-run-env.test-support.ts"

const bin = fileURLToPath(new URL("./effect-ci.ts", import.meta.url))
const ci = fileURLToPath(new URL("../../ci/src/index.ts", import.meta.url))
const env = { ...localRunEnv(), AI_AGENT: "", CLAUDECODE: "", EFFECT_CI_REMOTE_URL: "", NO_COLOR: "1", EFFECT_CI_TRACED: "", FSPY: "" }

const run = (root: string, during?: () => void) => new Promise<string>((resolve, reject) => {
  const child = spawn(process.execPath, [bin, "run", "--format=text", "-v"], { cwd: root, env: { ...env, CHECK_MS: during ? "2500" : "0" } })
  let output = "", pending = during
  const read = (chunk: Buffer) => {
    output += chunk.toString()
    if (pending && /reading /.test(output)) { const action = pending; pending = undefined; action() }
  }
  child.stdout.on("data", read)
  child.stderr.on("data", read)
  child.once("close", code => code === 0 ? resolve(output) : reject(new Error(`effect-ci exited ${code}:\n${output}`)))
})

// Named as the check does (`link/y.txt`), or as the commit does.
for (const [name, y] of [["", "y.txt"], [", also when it reads them through a symlink", "link/y.txt"]] as const)
test(`a check rerun after its real reads changed is replayed by the next run${name}`, { skip: !traceBinary() && "no effect-ci-trace for this platform" }, async () => {
  const root = mkdtempSync(join(tmpdir(), "effect-ci-supersede-rerun-"))
  try {
    mkdirSync(join(root, ".agents"))
    // which.txt names the file it reads: its last trace can't predict a newly named one.
    writeFileSync(join(root, "check.mjs"), `import { readFileSync } from "node:fs"
const name = readFileSync("which.txt", "utf8").trim()
console.log("reading " + name)
await new Promise(resolve => setTimeout(resolve, Number(process.env.CHECK_MS ?? 0)))
console.log("read " + name + ": " + readFileSync(name, "utf8").trim())`)
    writeFileSync(join(root, "which.txt"), "x.txt\n")
    writeFileSync(join(root, "x.txt"), "x\n")
    writeFileSync(join(root, "y.txt"), "y1\n")
    symlinkSync(".", join(root, "link"))
    writeFileSync(join(root, ".gitignore"), ".effect-ci/\n")
    writeFileSync(join(root, ".agents/ci.ts"), `import * as CI from ${JSON.stringify(ci)}
const checkout = CI.step("checkout", function* () { return yield* (yield* CI.Source).checkout() })
export const check = CI.step("check", function* () { yield* (yield* checkout).exec("node check.mjs") })
export default CI.on({ Push: () => check })
`)
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.email=ci@example.com", "-c", "user.name=CI", ...args], { cwd: root, encoding: "utf8" }).trim()
    git("init", "-q", "-b", "main")
    git("add", "-A")
    git("commit", "-qm", "init")
    git("checkout", "-qb", "feature")
    await run(root)
    writeFileSync(join(root, "which.txt"), `${y}\n`)
    git("commit", "-qam", "read y")
    let second = ""
    const output = await run(root, () => {
      writeFileSync(join(root, "y.txt"), "y2\n")
      git("commit", "-qam", "change y")
      second = git("rev-parse", "--short=7", "HEAD")
    })
    assert.match(output, new RegExp(`read 'y.txt', which ${second} changed: rerunning on ${second}`), output)
    assert.match(output, new RegExp(`read ${y}: y2`))
    const again = await run(root)
    assert.match(again, /↺ check {2}reused/, again)
    // Replayed, not run: no command header (a replay reprints what the rerun printed).
    assert.doesNotMatch(again, /▸ check/, again)
  } finally { rmSync(root, { recursive: true, force: true }) }
})
