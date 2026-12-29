import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import test from "node:test"
import { callsName } from "@effect-ci/ci/internal"
import { sharedTasksOf, taskCommandsPath, unsharedWhy } from "./shared-tasks.ts"

const vitePlus = realpathSync(fileURLToPath(new URL("../../../examples/vite-plus-cache/app/node_modules/vite-plus", import.meta.url)))
const trace = { reads: [], readDirs: [], writes: [], missing: [], env: [] } as unknown as Parameters<typeof sharedTasksOf>[1]

/** What a check that ran `command` shares, in a project with this vite.config.ts; `vp`: its own vp says this first. */
const shares = (config: string, command = "vp run code", vp = "") => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ci-shared-tasks-")))
  try {
    mkdirSync(join(root, "node_modules/.bin"), { recursive: true })
    symlinkSync(vitePlus, join(root, "node_modules/vite-plus"), "dir")
    writeFileSync(join(root, "node_modules/.bin/vp"), `#!/bin/sh\n${vp}\nexec node ${JSON.stringify(join(vitePlus, "bin/vp"))} "$@"\n`, { mode: 0o755 })
    writeFileSync(join(root, "package.json"), JSON.stringify({ name: "app", private: true, type: "module", scripts: { lint: "vp lint" } }))
    writeFileSync(join(root, "package-lock.json"), JSON.stringify({ name: "app", lockfileVersion: 3, packages: { "": { name: "app" } } }))
    writeFileSync(join(root, "vite.config.ts"), config)
    mkdirSync(dirname(join(root, taskCommandsPath)), { recursive: true })
    const commands = [{ command, cwd: root }]
    writeFileSync(join(root, taskCommandsPath), commands.map(each => JSON.stringify(each)).join("\n"))
    const shared = sharedTasksOf(root, trace)
    return shared && "commands" in shared ? "shared" : shared?.no
  } finally { rmSync(root, { recursive: true, force: true }) }
}
const task = (cache: string) => `export default { run: { cache: { scripts: true }, tasks: { code: { command: "vp lint"${cache} }, all: { command: "vp lint", dependsOn: ["code"] } } } }`

test("a task that lists its own inputs is never shared: Vite+ replays it whatever else it reads changed", () => {
  assert.equal(shares(task("")), "shared")
  assert.equal(shares(task(`, cache: { env: ["MODE"] }`)), "shared")
  assert.equal(shares(task(`, cache: { input: ["src/**"] }`), "vp run lint"), "shared", "no task of this check")
  const own = /^code has its own `cache\.input`/
  for (const input of [`["src/**"]`, `[]`, `[{ auto: true }, "!dist/**"]`]) assert.match(shares(task(`, cache: { input: ${input} }`))!, own, input)
  assert.match(shares(task(`, cache: { input: ["src/**"] }`), "vp run all")!, own, "one it depends on")
  assert.match(shares(`const list = ["src/**"]; export default async () => { console.log("loading"); return ${task(", cache: { input: list }").slice("export default ".length)} }`)!, own, "one the config computes")
})

test("a task that lists its own outputs is never shared: a replay brings back only those", () => {
  for (const output of [`[{ auto: true }, "!dist/**/*.map"]`, `["dist/**"]`, `[]`])
    assert.match(shares(task(`, cache: { output: ${output} }`))!, /^code has its own `cache\.output`/, output)
})

test("text before Vite+'s plan is skipped, and a plan that can't be read shares nothing and fails nothing", () => {
  assert.equal(shares(task(""), undefined, `echo "a new version is out"`), "shared")
  assert.match(shares(task(""), undefined, `echo "no plan"; exit 0`)!, /can't be read/)
  assert.match(shares(task(""), undefined, `exit 3`)!, /can't be read/)
})

test("what the host and pnpm keep for themselves doesn't stop sharing; a project's own Git read or file outside it does", () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "ci-shared-home-")))
  const { HOME } = process.env
  const why = (read: string, write: string) => {
    mkdirSync(dirname(join(home, write)), { recursive: true })
    writeFileSync(join(home, write), "{}")
    return unsharedWhy("/repo", { ...trace, reads: [`/repo/${read}`], writes: [join(home, write)] })
  }
  try {
    const evidence = ".git/effect-ci-host-evidence.jsonl", verified = ".cache/pnpm/lockfile-verified.jsonl"
    assert.equal(why(evidence, verified), undefined)
    process.env[callsName] = join(home, "check/calls")
    assert.equal(why(evidence, "check/calls"), undefined)
    process.env.HOME = home
    assert.equal(why(evidence, ".config/effect-ci/record-key"), undefined)
    assert.match(why(".git/config", verified)!, /reads \.git\/config/)
    assert.match(why(evidence, ".cache/pnpm/other.jsonl")!, /leaves .*other\.jsonl outside the project/)
  } finally { process.env.HOME = HOME; delete process.env[callsName]; rmSync(home, { recursive: true, force: true }) }
})
