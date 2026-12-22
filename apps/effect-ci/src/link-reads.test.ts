// A check that reads a file through a link depends on the file, not only on the name it used: queue candidates
// of a real repository with links in Git and in node_modules, each checked as the host does (a fresh
// checkout, the host's own traced install, then the traced check).
import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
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

type Files = Readonly<Record<string, string | { readonly link: string } | null>>
const project = (t: TestContext, files: Files, install = "true") => {
  const origin = temporary(t), tracer = traceBinary()!
  const git = (...args: ReadonlyArray<string>) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd: origin, encoding: "utf8" }).trim()
  const commit = (files: Files) => {
    for (const [path, content] of Object.entries(files)) {
      rmSync(join(origin, path), { recursive: true, force: true })
      mkdirSync(dirname(join(origin, path)), { recursive: true })
      if (typeof content === "string") writeFileSync(join(origin, path), content)
      else if (content) symlinkSync(content.link, join(origin, path))
    }
    git("add", "-A"); git("commit", "-qm", "c", "--allow-empty")
    return git("rev-parse", "HEAD")
  }
  git("init", "-q", "-b", "main")
  const first = commit({ ".gitignore": "node_modules\n.effect-ci\n", "package.json": '{"type":"module"}', "readme.md": "1", ...files })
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
    const installed = shell(projectInstall(install))
    assert.equal(installed.exitCode, 0, installed.stdout + installed.stderr)
    const { exitCode } = await runSuperseded(options, { ...check, root, interrupt: async () => {},
      execute: async command => shell(command),
      readFile: async path => existsSync(join(directory, path)) ? readFileSync(join(directory, path), "utf8").replaceAll(workspace, "/workspace") : undefined })
    if (exitCode === 0) landed.unshift(revision)
    return exitCode === 0 ? "passed" : "failed"
  }
  return { first, commit, queue }
}


const skip = { skip: !traceBinary() && "no tracer here" }
/** A check that passes while the text it reads at `path` has no "bad" in it. */
const reads = (path: string) => `import fs from "node:fs"; if (fs.readFileSync(${JSON.stringify(path)}, "utf8").includes("bad")) process.exit(1)`
const missing = (path: string) => `import fs from "node:fs"; if (fs.existsSync(${JSON.stringify(path)})) process.exit(1)`
const base: Files = { "config/limits.json": "ok", "other/limits.json": "bad", "app/a.txt": "" }

const cases: Readonly<Record<string, { readonly files: Files; readonly check: string; readonly breaks: Files }>> = {
  "a linked file": { files: { "limits.json": { link: "config/limits.json" } }, check: reads("limits.json"), breaks: { "config/limits.json": "bad" } },
  "a linked folder": { files: { "app/config": { link: "../config" } }, check: reads("app/config/limits.json"), breaks: { "config/limits.json": "bad" } },
  "a link to a link": { files: { "app/config": { link: "../config" }, "one": { link: "app/config" }, "two": { link: "one/limits.json" } }, check: reads("two"), breaks: { "config/limits.json": "bad" } },
  "a retargeted link": { files: { "app/config": { link: "../config" } }, check: reads("app/config/limits.json"), breaks: { "app/config": { link: "../other" } } },
  "a retargeted link in the middle": { files: { "app/config": { link: "../config" }, "one": { link: "app/config" } }, check: reads("one/limits.json"), breaks: { "app/config": { link: "../other" } } },
  "a deleted target": { files: { "limits.json": { link: "config/limits.json" } }, check: reads("limits.json"), breaks: { "config/limits.json": null } },
  "a missing file in a linked folder": { files: { "app/config": { link: "../config" } }, check: missing("app/config/new.json"), breaks: { "config/new.json": "" } },
  "a listed linked folder": { files: { "app/config": { link: "../config" } }, check: `import fs from "node:fs"; if (fs.readdirSync("app/config").length > 1) process.exit(1)`, breaks: { "config/new.json": "" } },
  "a link that isn't there yet": { files: {}, check: missing("app/config/limits.json"), breaks: { "app/config": { link: "../config" } } },
  "a folder that becomes a link": { files: { "app/config/limits.json": "ok" }, check: missing("app/config/new.json"), breaks: { "app/config": { link: "../config" }, "config/new.json": "" } },
  "a folder above a linked one": { files: { "deep/er/a.txt": "", "app/deep": { link: "../deep/er" }, "deep/limits.json": "ok" }, check: reads("app/deep/../limits.json"), breaks: { "deep/limits.json": "bad" } },
  "a link the check makes": { files: {}, check: `import fs from "node:fs"; fs.symlinkSync("config", "made"); ${reads("made/limits.json").slice(24)}`, breaks: { "config/limits.json": "bad" } },
  "a link the check makes and removes": { files: {}, check: `import fs from "node:fs"; fs.symlinkSync("config", "made"); const text = fs.readFileSync("made/limits.json", "utf8"); fs.unlinkSync("made"); if (text.includes("bad")) process.exit(1)`, breaks: { "config/limits.json": "bad" } },
  "a link outside the checkout, back into it": { files: {}, check: `import fs from "node:fs"; import os from "node:os"; const made = fs.mkdtempSync(os.tmpdir() + "/link-") + "/made"; fs.symlinkSync(process.cwd() + "/config", made); if (fs.readFileSync(made + "/limits.json", "utf8").includes("bad")) process.exit(1)`, breaks: { "config/limits.json": "bad" } },
  "a file the check moves": { files: {}, check: `import fs from "node:fs"; fs.renameSync("config/limits.json", "moved"); ${reads("moved").slice(24)}`, breaks: { "config/limits.json": "bad" } },
}
for (const [name, { files, check, breaks }] of Object.entries(cases)) test(`${name}: a commit that breaks what it leads to never lands on an earlier pass`, skip, async t => {
  const { first, commit, queue } = project(t, { ...base, ...files, "a.test.mjs": check })
  assert.equal(await queue(first), "passed")
  assert.equal(await queue(commit(breaks)), "failed")
})

test("a check that reads through links is reused while what they lead to is unchanged", skip, async t => {
  const outside = temporary(t)
  writeFileSync(join(outside, "tool.json"), "ok")
  const { first, commit, queue } = project(t, { ...base, "app/config": { link: "../config" }, "limits.json": { link: "app/config/limits.json" }, "tool.json": { link: join(outside, "tool.json") },
    "loop": { link: "loop" }, "a.test.mjs": `${reads("limits.json")}\n${reads("tool.json").slice(24)}\n${missing("app/config/new.json").slice(24)}` })
  assert.equal(await queue(first), "passed")
  assert.equal(await queue(commit({ "readme.md": "2" })), "reused")
  // One that leads out of the checkout: its own target is all a commit can change.
  assert.equal(await queue(commit({ "tool.json": { link: join(outside, "missing.json") } })), "failed")
})

for (const [install, lock, dependency, folder] of [
  ["npm ci", "npm install --package-lock-only --ignore-scripts", "*", "node_modules"],
  ["pnpm install --frozen-lockfile --offline", "pnpm install --lockfile-only --offline", "workspace:*", "packages/app/node_modules"],
] as const) for (const [how, check, breaks] of [
  ["reads", reads(`${folder}/@acme/db/src/index.js`), { "packages/db/src/index.js": "bad" }],
  ["looks for a file", missing(`${folder}/@acme/db/src/new.js`), { "packages/db/src/new.js": "" }],
] as ReadonlyArray<readonly [string, string, Files]>) test(`${install}: a check that ${how} through a workspace package's link in node_modules runs again when the package changed`, skip, async t => {
  const manifest = (name: string, more = {}) => JSON.stringify({ name, version: "1.0.0", type: "module", ...more })
  const files: Files = { "package.json": manifest("root", { private: true, workspaces: ["packages/*"] }), "pnpm-workspace.yaml": "packages: ['packages/*']\n",
    "packages/db/package.json": manifest("@acme/db"), "packages/db/src/index.js": "ok", "packages/app/package.json": manifest("@acme/app", { dependencies: { "@acme/db": dependency } }), "a.test.mjs": check }
  const made = temporary(t)
  for (const [path, text] of Object.entries(files)) { mkdirSync(dirname(join(made, path)), { recursive: true }); writeFileSync(join(made, path), text as string) }
  execFileSync("sh", ["-c", lock], { cwd: made, stdio: "ignore" })
  const lockfile = install.startsWith("npm") ? "package-lock.json" : "pnpm-lock.yaml"
  const { first, commit, queue } = project(t, { ...files, [lockfile]: readFileSync(join(made, lockfile), "utf8") }, install)
  assert.equal(await queue(first), "passed")
  assert.equal(await queue(commit({ "readme.md": "2" })), "reused")
  assert.equal(await queue(commit(breaks)), "failed")
})

test("an install script that reads through a link makes every check depend on what it leads to", skip, async t => {
  const { first, commit, queue } = project(t, { ...base, "app/config": { link: "../config" }, "package.json": JSON.stringify({ name: "x", version: "1.0.0", type: "module", scripts: { prepare: "mkdir -p node_modules && cp app/config/limits.json node_modules/built" } }),
    "package-lock.json": JSON.stringify({ name: "x", version: "1.0.0", lockfileVersion: 3, packages: { "": { name: "x", version: "1.0.0" } } }), "a.test.mjs": reads("node_modules/built") }, "npm ci")
  assert.equal(await queue(first), "passed")
  assert.equal(await queue(commit({ "readme.md": "2" })), "reused")
  assert.equal(await queue(commit({ "config/limits.json": "bad" })), "failed")
})
