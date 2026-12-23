import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import test from "node:test"
import * as Supersede from "@effect-ci/ci/supersede"
import { traceBinary } from "@effect-ci/ci/trace"
import { BranchState, branchSupersede, reusedResult, runSuperseded } from "./branch-supersede.ts"

// A tracer names a file as the check does, and a commit names the file a link leads to. Compared as they
// are, a queued commit that broke `config/limits.json` landed on an earlier pass of a check that reads it
// as `app/config/limits.json`. The checks, their traces and Git are real; the queue is a stand-in.
const storage = () => {
  const map = new Map<string, any>()
  return { get: async (key: string) => structuredClone(map.get(key)),
    put: async (key: any, value?: any) => { typeof key === "string" ? map.set(key, structuredClone(value)) : Object.entries(key).forEach(([name, item]) => map.set(name, structuredClone(item))) },
    delete: async (key: any) => { [key].flat().forEach(name => map.delete(name)) },
    list: async ({ prefix = "" }: any = {}) => new Map([...map].filter(([name]) => name.startsWith(prefix))) } as any
}

type Links = Readonly<Record<string, string>>
/** What the second of two queued commits did: "reused", or its check's exit code. */
const second = async (t: test.TestContext, check: string, links: Links, change: (at: string) => void): Promise<string | number> => {
  const temp = () => { const path = realpathSync(mkdtempSync(join(tmpdir(), "effect-ci-links-"))); t.after(() => rmSync(path, { recursive: true, force: true })); return path }
  const origin = temp()
  const git = (...args: Array<string>) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd: origin, encoding: "utf8" }).trim()
  const commit = () => { git("add", "-A"); git("commit", "-qm", "x"); return git("rev-parse", "HEAD") }
  git("init", "-q", "-b", "main")
  for (const [path, text] of Object.entries({ "check.mjs": `import fs from "node:fs"\n${check}`, "config/limits.json": "5", "other/limits.json": "500", "README.md": "one", "app/kept.txt": "" })) {
    mkdirSync(dirname(join(origin, path)), { recursive: true })
    writeFileSync(join(origin, path), text)
  }
  writeFileSync(join(origin, ".gitignore"), ".effect-ci\n")
  for (const [link, to] of Object.entries(links)) { mkdirSync(dirname(join(origin, link)), { recursive: true }); symlinkSync(to, join(origin, link)) }
  const commits = [commit()]
  change(origin)
  commits.push(commit())
  const landed: Array<string> = [], states = new Map<string, any>()
  const namespace = { getByName: (name: string) => states.get(name) ?? states.set(name, Object.assign(new BranchState(storage()), { watch: async () => {}, unwatch: async () => {} })).get(name) } as any
  const queue = async (sha: string) => {
    const options = { ...branchSupersede({ namespace, repository: "r", ref: undefined, revision: sha, queue: { base: "main" }, landings: async () => landed,
      defaultBranch: "main", environment: "image", tracer: "the-tracer", changes: async (from, to) => Supersede.commitChanges(origin, from, to) })!, subscribe: async () => async () => {} }
    const root = "/workspace/repository", work = temp(), at = join(work, "repository")
    const asked = { stepId: "check", command: "node check.mjs", cwd: root, root, run: sha, commit: sha, interrupt: async () => {} }
    if (await reusedResult(options, asked)) return "reused"
    execFileSync("git", ["clone", "-q", origin, at])
    execFileSync("git", ["checkout", "-q", sha], { cwd: at })
    const { EFFECT_CI_TRACED: _, ...env } = process.env
    return (await runSuperseded(options, { ...asked,
      readFile: async path => existsSync(join(at, path)) ? readFileSync(join(at, path), "utf8").replaceAll(work, "/workspace") : undefined,
      execute: async command => {
        // The tracer last: on a host this checkout is in /workspace itself.
        const done = spawnSync("/bin/sh", ["-c", command.replaceAll("/workspace", work).replaceAll("the-tracer", traceBinary()!)], { cwd: at, encoding: "utf8", env })
        return { exitCode: done.status ?? 1, stdout: done.stdout, stderr: done.stderr }
      } })).exitCode
  }
  assert.equal(await queue(commits[0]!), 0, "the first commit passes")
  landed.unshift(commits[0]!)
  return queue(commits[1]!)
}

const limit = (path: string) => `if (Number(fs.readFileSync(${JSON.stringify(path)}, "utf8")) > 10) process.exit(1)`
const breaks = (at: string) => writeFileSync(join(at, "config/limits.json"), "500")
const relink = (link: string, to: string) => (at: string) => { rmSync(join(at, link)); symlinkSync(to, join(at, link)) }
const folder = { "app/config": "../config" }

const wrong: Record<string, readonly [string, Links, (at: string) => void]> = {
  "through a linked folder": [limit("app/config/limits.json"), folder, breaks],
  "through a linked file": [limit("limits.json"), { "limits.json": "config/limits.json" }, breaks],
  "through a link to a link": [limit("deep/er/limits.json"), { "deep/er": "../app/config", ...folder }, breaks],
  "through a link that now leads elsewhere": [limit("app/config/limits.json"), folder, relink("app/config", "../other")],
  "through a link in the middle that now leads elsewhere": [limit("a/limits.json"), { a: "b", b: "config" }, relink("b", "other")],
  "through a link with a space and a backslash in its name": [limit("app/my \\config/limits.json"), { "app/my \\config": "../config" }, breaks],
  "through a link in a node_modules folder Git tracks": [limit("fixtures/node_modules/config/limits.json"), { "fixtures/node_modules/config": "../../config" }, breaks],
  "through a link the check made and removed": [`fs.symlinkSync("config", "made"); const read = fs.readFileSync("made/limits.json", "utf8"); fs.unlinkSync("made"); if (Number(read) > 10) process.exit(1)`, {}, breaks],
  "through a link outside the checkout that leads back into it": [`import { mkdtempSync } from "node:fs"; import { tmpdir } from "node:os"; const out = mkdtempSync(tmpdir() + "/effect-ci-links-"); fs.symlinkSync(process.cwd() + "/config", out + "/made"); if (Number(fs.readFileSync(out + "/made/limits.json", "utf8")) > 10) process.exit(1)`, {}, breaks],
  "through a link the check made itself": [`fs.symlinkSync("config", "made"); ${limit("made/limits.json")}`, {}, breaks],
  "a file that isn't there yet, through a link": [`if (fs.existsSync("app/config/extra.json")) process.exit(1)`, folder, at => writeFileSync(join(at, "config/extra.json"), "")],
  "a folder's listing, through a link": [`if (fs.readdirSync("app/config").length > 1) process.exit(1)`, folder, at => writeFileSync(join(at, "config/extra.json"), "")],
  "a file a link led nowhere to": [`if (fs.existsSync("app/later/x")) process.exit(1)`, { "app/later": "../later" }, at => { mkdirSync(join(at, "later")); writeFileSync(join(at, "later/x"), "") }],
}
for (const [name, [check, links, change]] of Object.entries(wrong))
  test(`a queued commit that changes what a check read runs it again: ${name}`, async t => assert.equal(await second(t, check, links, change), 1))

test("a queued commit that changes nothing a check read, through a link or not, still reuses its pass", async t => {
  const reads = `${limit("app/config/limits.json")}; ${limit("config/limits.json")}`
  assert.equal(await second(t, reads, folder, at => { writeFileSync(join(at, "README.md"), "two"); writeFileSync(join(at, "other/limits.json"), "600") }), "reused")
})

test("a check that reads through a link whose end can't be found counts for no other commit", async t =>
  assert.notEqual(await second(t, `fs.existsSync("loop"); ${limit("config/limits.json")}`, { loop: "loop" }, at => writeFileSync(join(at, "README.md"), "two")), "reused"))

test("a link's name may hold a line break", async t => {
  const links = { "odd\nname": "config" }, check = limit("odd\nname/limits.json")
  assert.equal(await second(t, check, links, at => writeFileSync(join(at, "README.md"), "two")), "reused")
  assert.equal(await second(t, check, links, breaks), 1)
})
