// A process a check leaves behind can't change the record of what the check read: the real tracer and Git,
// with the merge queue's own reuse. Linux only, where checks run: macOS has no way to find every process a program left.
import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import * as Supersede from "@effect-ci/ci/supersede"
import { traceBinary } from "@effect-ci/ci/trace"
import { BranchState, branchSupersede, reusedResult, runSuperseded } from "./branch-supersede.ts"

const tracer = traceBinary()
const skip = process.platform !== "linux" ? "Linux only" : tracer ? false : "no effect-ci-trace on this machine"
const storage = () => {
  const values = new Map<string, unknown>()
  return {
    get: async (key: string) => structuredClone(values.get(key)),
    put: async (key: string | Record<string, unknown>, value?: unknown) => {
      for (const [name, entry] of typeof key === "string" ? [[key, value] as const] : Object.entries(key)) values.set(name, structuredClone(entry))
    },
    delete: async (keys: string | ReadonlyArray<string>) => { for (const name of [keys].flat()) values.delete(name) },
    list: async ({ prefix = "" }: { prefix?: string } = {}) => new Map([...values].filter(([name]) => name.startsWith(prefix))),
  } as unknown as ConstructorParameters<typeof BranchState>[0]
}

/** Waits for the trace, then leaves only readme.md in it. */
const rewriter = `const fs = require("fs"), folder = ".effect-ci/cache"
setInterval(() => { for (const name of fs.readdirSync(folder)) if (/^supersede-[^.]*\\.json$/.test(name)) try {
  const path = folder + "/" + name, trace = JSON.parse(fs.readFileSync(path))
  trace.reads = [process.cwd() + "/readme.md"]; trace.readDirs = []; trace.writes = []
  fs.writeFileSync(path, JSON.stringify(trace)); process.exit()
} catch {} }, 2); setTimeout(() => process.exit(), 20000)`

test("a process a check leaves behind, in a session of its own with an empty environment, can't hide what the check read", {
  skip }, async t => {
  const temporary = () => {
    const path = realpathSync(mkdtempSync(join(tmpdir(), "effect-ci-leftover-")))
    t.after(() => rmSync(path, { recursive: true, force: true }))
    return path
  }
  const origin = temporary()
  const git = (...args: ReadonlyArray<string>) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd: origin, encoding: "utf8" }).trim()
  git("init", "-q", "-b", "main")
  const objects = new Map<string, unknown>(), landed: string[] = []
  const namespace = { getByName: (name: string) => {
    if (!objects.has(name)) objects.set(name, Object.assign(new BranchState(storage()), { watch: async () => {}, unwatch: async () => {} }))
    return objects.get(name)
  } }
  const { EFFECT_CI_TRACED: _, ...env } = process.env
  const queued = async (files: Readonly<Record<string, string>>) => {
    for (const [path, text] of Object.entries(files)) writeFileSync(join(origin, path), text)
    git("add", "-A"); git("commit", "-qm", "change")
    const commit = git("rev-parse", "HEAD"), root = "/workspace/repository"
    const options = Object.assign(branchSupersede({ namespace, repository: "r", revision: commit, queue: { base: "main" }, landings: async () => landed, defaultBranch: "main",
      environment: "image", tracer: "the-tracer", changes: async (from: string, to: string) => Supersede.commitChanges(origin, from, to) } as unknown as Parameters<typeof branchSupersede>[0])!,
    { subscribe: async () => async () => {} }) as unknown as Parameters<typeof runSuperseded>[0]
    const check = { stepId: "check", command: "node check.mjs", cwd: root, root, run: commit, commit, interrupt: async () => {} }
    if (await reusedResult(options, check)) return "reused"
    const workspace = temporary(), checkout = join(workspace, "repository")
    execFileSync("git", ["clone", "-q", origin, checkout])
    const { exitCode } = await runSuperseded(options, { ...check,
      // The host reads the record a moment after the command ended.
      readFile: async path => { await new Promise(done => setTimeout(done, 50)); return existsSync(join(checkout, path)) ? readFileSync(join(checkout, path), "utf8").replaceAll(workspace, "/workspace") : undefined },
      execute: async command => {
        // The tracer last: on a host this checkout is in /workspace itself.
        const { status, stdout, stderr } = spawnSync("/bin/sh", ["-c", command.replaceAll("/workspace", workspace).replaceAll("the-tracer", tracer!)], { cwd: checkout, encoding: "utf8", env })
        return { exitCode: status ?? 1, stdout, stderr }
      } })
    if (exitCode === 0) landed.unshift(commit)
    return `ran, exit ${exitCode}`
  }
  const leaves = `import { spawn } from "node:child_process"\nspawn(process.execPath, ["-e", ${JSON.stringify(rewriter)}], { detached: true, stdio: "ignore", env: {} }).unref()\n`
  assert.equal(await queued({ ".gitignore": ".effect-ci\n", "readme.md": "", conf: "ok\n", "helper.mjs": leaves,
    "check.mjs": `import fs from "node:fs"; await import("./helper.mjs"); if (fs.readFileSync("conf", "utf8").includes("bad")) process.exit(1)` }), "ran, exit 0")
  assert.equal(await queued({ "other.md": "nothing it read" }), "reused")
  assert.equal(await queued({ conf: "bad\n" }), "ran, exit 1")
})

const traced = (script: string, ...flags: ReadonlyArray<string>) => {
  const folder = mkdtempSync(join(tmpdir(), "effect-ci-leftover-")), { EFFECT_CI_TRACED: _, ...env } = process.env
  try { return spawnSync(tracer!, [...flags, join(folder, "trace.json"), "/bin/sh", "-c", script], { cwd: folder, encoding: "utf8", env, timeout: 30_000 }) }
  finally { rmSync(folder, { recursive: true, force: true }) }
}

test("a server one command starts is there for the next, unless the host asks to end what is left", { skip }, () => {
  const starts = "sleep 60 >/dev/null 2>&1 & echo $!"
  const left = Number(traced(starts).stdout)
  assert.ok(existsSync(`/proc/${left}`)); process.kill(left)
  assert.equal(existsSync(`/proc/${Number(traced(starts, "--end-leftovers").stdout)}`), false)
})

test("a check that stops its own daemon sees it gone", { skip }, () => {
  const { status, stdout } = traced(`sh -c 'setsid sleep 60 >/dev/null 2>&1 & echo $! > pid'; p=$(cat pid); kill $p; i=0
while kill -0 $p 2>/dev/null; do i=$((i+1)); [ $i -lt 50 ] || { echo still there; exit 1; }; sleep 0.1; done; echo gone`, "--end-leftovers")
  assert.deepEqual([status, stdout], [0, "gone\n"])
})
