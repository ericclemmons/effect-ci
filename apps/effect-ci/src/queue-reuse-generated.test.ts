// A queued commit must never land on a pass that read what an install built (REVIEW-1 on #959): two merge
// queue candidates of a real repository, each checked as the host does: a fresh checkout, the host's own
// traced install, then the traced check.
import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import test, { type TestContext } from "node:test"
import * as Supersede from "@effect-ci/ci/supersede"
import { traceBinary } from "@effect-ci/ci/trace"
import { BranchState, branchSupersede, reusedResult, runSuperseded, type SupersedeRun } from "../../../packages/cloudflare/src/branch-supersede.ts"
import { projectInstall } from "./standalone-program.ts"

const storage = () => {
  const values = new Map<string, unknown>()
  return {
    get: async (key: string) => structuredClone(values.get(key)),
    put: async (key: string | object, value?: unknown) => { for (const [name, entry] of typeof key === "string" ? [[key, value] as const] : Object.entries(key)) values.set(name, structuredClone(entry)) },
    delete: async (keys: string | ReadonlyArray<string>) => { for (const name of [keys].flat()) values.delete(name) },
    list: async ({ prefix }: { prefix: string }) => new Map([...values].filter(([name]) => name.startsWith(prefix))),
  } as unknown as ConstructorParameters<typeof BranchState>[0]
}

const temporary = (t: TestContext) => {
  const path = realpathSync(mkdtempSync(join(tmpdir(), "effect-ci-generated-")))
  t.after(() => rmSync(path, { recursive: true, force: true }))
  return path
}

/** A project whose `prepare` builds dist/ from src/, and a check that imports lib.js from `folder`. */
const project = (t: TestContext, folder: "dist" | "src", also = "") => {
  const origin = temporary(t), tracer = traceBinary()!
  const git = (...args: ReadonlyArray<string>) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd: origin, encoding: "utf8" }).trim()
  const commit = (files: Readonly<Record<string, string>>) => {
    for (const [path, text] of Object.entries(files)) { mkdirSync(dirname(join(origin, path)), { recursive: true }); writeFileSync(join(origin, path), text) }
    git("add", "-A"); git("commit", "-qm", "c", "--allow-empty")
    return git("rev-parse", "HEAD")
  }
  git("init", "-q", "-b", "main")
  writeFileSync(join(origin, "package.json"), JSON.stringify({ name: "x", version: "1.0.0", type: "module", scripts: { prepare: "node build.mjs" } }))
  execFileSync("npm", ["install", "--package-lock-only", "--ignore-scripts"], { cwd: origin, stdio: "ignore" })
  const first = commit({
    ".gitignore": "dist\nnode_modules\n.effect-ci\n", "readme.md": "1",
    "build.mjs": "import f from 'node:fs'; f.mkdirSync('dist', { recursive: true }); f.writeFileSync('dist/lib.js', f.readFileSync('src/lib.js'))",
    "src/lib.js": "export const add = (a, b) => a + b\n",
    "a.test.mjs": `import { add } from './${folder}/lib.js'; if (add(1, 2) !== 3) process.exit(1); ${also}`,
  })
  const objects = new Map<string, BranchState>(), landed: Array<string> = []
  const namespace = { getByName: (name: string) => objects.get(name) ?? objects.set(name, new BranchState(storage())).get(name)! } as unknown as DurableObjectNamespace
  /** The queue's run of `commit`; a pass lands it. */
  const queue = async (revision: string) => {
    const options: SupersedeRun = { ...branchSupersede({ namespace, repository: "repo", ref: undefined, revision, queue: { base: "main" }, landings: async () => landed,
      defaultBranch: "main", environment: "image", tracer: "/usr/local/bin/effect-ci-trace", changes: async (from, to) => Supersede.commitChanges(origin, from, to) })!, subscribe: async () => async () => {} }
    const root = "/workspace/repository", check = { stepId: "test", command: "node a.test.mjs", cwd: root, run: `run ${revision}`, commit: revision }
    if (await reusedResult(options, check)) { landed.unshift(revision); return "reused" }
    const workspace = temporary(t), directory = join(workspace, "repository"), { EFFECT_CI_TRACED: _, ...env } = process.env
    // The Container's paths and Linux's tools, in this folder. The tracer last: on a host this checkout is in /workspace too.
    const shell = (command: string) => {
      const done = spawnSync("/bin/sh", ["-c", command.replaceAll("/workspace", workspace).replaceAll("/usr/local/bin/effect-ci-trace", tracer).replaceAll("date +%s%3N", "echo 0").replaceAll("sha256sum", "cksum")], { cwd: directory, encoding: "utf8", env: { ...env, CI: "true" } })
      return { exitCode: done.status ?? 1, stdout: done.stdout, stderr: done.stderr }
    }
    execFileSync("git", ["clone", "-q", origin, directory]); execFileSync("git", ["checkout", "-q", revision], { cwd: directory })
    const install = shell(projectInstall("npm ci"))
    assert.equal(install.exitCode, 0, install.stdout + install.stderr)
    const { exitCode } = await runSuperseded(options, { ...check, root, interrupt: async () => {},
      execute: async command => shell(command),
      readFile: async path => existsSync(join(directory, path)) ? readFileSync(join(directory, path), "utf8").replaceAll(workspace, "/workspace") : undefined })
    if (exitCode === 0) landed.unshift(revision)
    return exitCode === 0 ? "passed" : "failed"
  }
  return { first, commit, queue }
}

for (const folder of ["dist", "src"] as const)
  test(`a queued commit that breaks src/ never lands on an earlier pass, when the check reads ${folder}/`, { skip: !traceBinary() && "no tracer here" }, async t => {
    const { first, commit, queue } = project(t, folder)
    assert.equal(await queue(first), "passed")
    assert.equal(await queue(commit({ "src/lib.js": "export const add = (a, b) => a - b\n" })), "failed")
  })

// So a pass that wasn't reused above was refused for what it read.
for (const folder of ["dist", "src"] as const) test(`a queued commit that changes nothing a check reads still reuses its pass, when the check reads ${folder}/`, { skip: !traceBinary() && "no tracer here" }, async t => {
  const { first, commit, queue } = project(t, folder)
  assert.equal(await queue(first), "passed")
  assert.equal(await queue(commit({ "readme.md": "2" })), "reused")
})

test("a queued check that reads the checkout's commit from Git runs again for another commit", { skip: !traceBinary() && "no tracer here" }, async t => {
  const { first, commit, queue } = project(t, "src", "(await import('node:fs')).readFileSync('.git/HEAD')")
  assert.equal(await queue(first), "passed")
  assert.equal(await queue(commit({ "readme.md": "2" })), "passed")
})
