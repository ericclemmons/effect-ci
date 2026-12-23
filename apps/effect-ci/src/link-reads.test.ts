// A check that reads a file through a link depends on the file, not only on the name it used: queue candidates
// of a real repository with links in Git and in node_modules, each checked as the host does (a fresh
// checkout, the host's own traced install, then the traced check).
import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import test, { type TestContext } from "node:test"
import * as CI from "@effect-ci/ci"
import * as CIInternal from "@effect-ci/ci/internal"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Supersede from "@effect-ci/ci/supersede"
import { traceBinary } from "@effect-ci/ci/trace"
import { approvedResult, BranchState, branchSupersede, reusedResult, runSuperseded, type SupersedeRun } from "../../../packages/cloudflare/src/branch-supersede.ts"
import { planProgram } from "./plan-runtime.ts"
import { plannedChecks, projectInstall } from "./standalone-program.ts"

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
const project = (t: TestContext, files: Files, install: string | { readonly found: Readonly<Record<string, string>> } = "true") => {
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
  const namespace = { getByName: (name: string) => objects.get(name) ?? objects.set(name, Object.assign(new BranchState(storage()), { watch: async () => {}, unwatch: async () => {} })).get(name)! } as unknown as DurableObjectNamespace
  const changes = async (from: string, to: string) => Supersede.commitChanges(origin, from, to), root = "/workspace/repository"
  /** A Container with `revision` checked out and installed: what its check runs in. */
  const container = (revision: string) => {
    const workspace = temporary(t), directory = join(workspace, "repository"), { EFFECT_CI_TRACED: _, ...env } = process.env
    // The Container's paths and Linux's tools, in this folder.
    const execute = async (command: string) => {
      const done = spawnSync("/bin/sh", ["-c", command.replaceAll("/workspace", workspace).replaceAll("/usr/local/bin/effect-ci-trace", tracer).replaceAll("date +%s%3N", "echo 0").replaceAll("sha256sum", "cksum")], { cwd: directory, encoding: "utf8", env: { ...env, CI: "true" } })
      return { exitCode: done.status ?? 1, stdout: done.stdout, stderr: done.stderr }
    }
    execFileSync("git", ["clone", "-q", origin, directory]); execFileSync("git", ["checkout", "-q", revision], { cwd: directory })
    return { root, cwd: root, commit: revision, interrupt: async () => {}, execute, install: async () => {
      // Its image brought these: no install says what made them.
      if (typeof install !== "string") {
        for (const [path, text] of Object.entries(install.found)) { mkdirSync(dirname(join(directory, path)), { recursive: true }); writeFileSync(join(directory, path), text) }
        return
      }
      const installed = await execute(projectInstall(install))
      assert.equal(installed.exitCode, 0, installed.stdout + installed.stderr)
    }, readFile: async (path: string) => existsSync(join(directory, path)) ? readFileSync(join(directory, path), "utf8").replaceAll(workspace, "/workspace") : undefined }
  }
  /** The check on `revision`: in the queue, or pushed to a branch. A queued pass lands it. */
  const run = async (revision: string, branch?: string) => {
    const options: SupersedeRun = { ...branchSupersede({ namespace, repository: "repo", revision, defaultBranch: "main", environment: "image", changes,
      ...(branch ? { ref: `refs/heads/${branch}`, mainRun: async (run: string) => run.startsWith("main ") } : { ref: undefined, queue: { base: "main" }, landings: async () => landed }) })!, subscribe: async () => async () => {} }
    const check = { ...container(revision), stepId: "test", command: "node a.test.mjs", run: `${branch} ${revision}` }
    if (await reusedResult(options, check)) { if (!branch) landed.unshift(revision); return "reused" }
    await check.install()
    const { exitCode } = await runSuperseded(options, check)
    if (exitCode === 0 && !branch) landed.unshift(revision)
    return exitCode === 0 ? "passed" : "failed"
  }
  /** A step that asks for an approval once `revision` landed: whether it was asked, and what it did then. */
  const deploys = Object.assign(new BranchState(storage()), { watch: async () => {}, unwatch: async () => {} })
  const deploy = async (revision: string, sameFiles = false) => {
    landed.unshift(revision)
    await deploys.push(revision)
    const options: SupersedeRun = { coordinator: deploys, branch: "main", protected: true, environment: "image", landed: async () => landed, changes, subscribe: async () => async () => {} }
    const check = { ...container(revision), stepId: "ship", run: `ship ${revision}` }
    await check.install()
    const asked = "node a.test.mjs", command = `${CIInternal.approvedRequestPrefix}k; APPROVED=1 ${asked}`
    assert.equal((await runSuperseded(options, { ...check, command: asked })).exitCode, 4)
    if (await approvedResult(options, { ...check, command, asked, sameFiles, later: [] })) return "approved before"
    return `asked, ${(await runSuperseded(options, { ...check, command })).stdout.trim()}`
  }
  return { first, commit, queue: (revision: string) => run(revision), push: (branch: string, revision: string) => run(revision, branch), deploy }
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
  "a link the check makes, writes below and removes": { files: {}, check: `import fs from "node:fs"; fs.symlinkSync("config", "made"); fs.writeFileSync("made/tmp", ""); const text = fs.readFileSync("made/limits.json", "utf8"); fs.unlinkSync("made/tmp"); fs.unlinkSync("made"); if (text.includes("bad")) process.exit(1)`, breaks: { "config/limits.json": "bad" } },
  "a file link the check makes and removes": { files: {}, check: `import fs from "node:fs"; import os from "node:os"; let text; fs.symlinkSync("config/limits.json", "made"); text = fs.readFileSync("made", "utf8"); fs.unlinkSync("made"); if (text.includes("bad")) process.exit(1)`, breaks: { "config/limits.json": "bad" } },
  "a file link the check replaces with a file": { files: {}, check: `import fs from "node:fs"; import os from "node:os"; let text; fs.symlinkSync("config/limits.json", "made"); text = fs.readFileSync("made", "utf8"); fs.unlinkSync("made"); fs.writeFileSync("made", ""); if (text.includes("bad")) process.exit(1)`, breaks: { "config/limits.json": "bad" } },
  "a link the check points elsewhere after": { files: {}, check: `import fs from "node:fs"; import os from "node:os"; let text; fs.symlinkSync("config", "made"); text = fs.readFileSync("made/limits.json", "utf8"); fs.unlinkSync("made"); fs.symlinkSync("app", "made"); if (text.includes("bad")) process.exit(1)`, breaks: { "config/limits.json": "bad" } },
  "a link the check makes under one name and reads under another": { files: {}, check: `import fs from "node:fs"; import os from "node:os"; let text; fs.symlinkSync("config", "made"); fs.renameSync("made", "moved"); text = fs.readFileSync("moved/limits.json", "utf8"); fs.unlinkSync("moved"); if (text.includes("bad")) process.exit(1)`, breaks: { "config/limits.json": "bad" } },
  "a link in a folder the check moves": { files: {}, check: `import fs from "node:fs"; import os from "node:os"; let text; fs.mkdirSync("made"); fs.symlinkSync("../config", "made/to"); fs.renameSync("made", "moved"); text = fs.readFileSync("moved/to/limits.json", "utf8"); fs.rmSync("moved", { recursive: true }); if (text.includes("bad")) process.exit(1)`, breaks: { "config/limits.json": "bad" } },
  "a link to the checkout in a temporary folder that is removed": { files: {}, check: `import fs from "node:fs"; import os from "node:os"; let text; const at = fs.mkdtempSync(os.tmpdir() + "/link-"); fs.symlinkSync(process.cwd(), at + "/repo"); text = fs.readFileSync(at + "/repo/config/limits.json", "utf8"); fs.rmSync(at, { recursive: true }); if (text.includes("bad")) process.exit(1)`, breaks: { "config/limits.json": "bad" } },
  "a hard link the check makes and removes": { files: {}, check: `import fs from "node:fs"; import os from "node:os"; let text; fs.linkSync("config/limits.json", "made"); text = fs.readFileSync("made", "utf8"); fs.unlinkSync("made"); if (text.includes("bad")) process.exit(1)`, breaks: { "config/limits.json": "bad" } },
  "a folder the check moves away and back": { files: {}, check: `import fs from "node:fs"; let text = ""; fs.renameSync("config", "moved"); text = fs.readFileSync("moved/limits.json", "utf8"); fs.renameSync("moved", "config"); if (text.includes("bad")) process.exit(1)`, breaks: { "config/limits.json": "bad" } },
  "a folder it once tried to write to, moved away and back": { files: {}, check: `import fs from "node:fs"; let text = ""; try { fs.writeFileSync("config", "") } catch {}; fs.renameSync("config", "moved"); text = fs.readFileSync("moved/limits.json", "utf8"); fs.renameSync("moved", "config"); if (text.includes("bad")) process.exit(1)`, breaks: { "config/limits.json": "bad" } },
  "a folder the check lists where it moved it, and moves back": { files: {}, check: `import fs from "node:fs"; let text = ""; fs.renameSync("config", "moved"); if (fs.readdirSync("moved").length > 1) text = "bad"; fs.renameSync("moved", "config"); if (text.includes("bad")) process.exit(1)`, breaks: { "config/new.json": "" } },
  "the whole checkout, moved away and back": { files: {}, check: `import fs from "node:fs"; const at = process.cwd(); process.chdir(".."); fs.renameSync(at, at + "2"); const text = fs.readFileSync(at + "2/config/limits.json", "utf8"); fs.renameSync(at + "2", at); if (text.includes("bad")) process.exit(1)`, breaks: { "config/limits.json": "bad" } },
  ...(process.platform === "linux" && { "a folder moved by way of /proc": { files: {}, check: `import fs from "node:fs"; import { execFileSync } from "node:child_process"; if (execFileSync("sh", ["-c", "cd app; mv /proc/self/cwd/../config ../moved; cat ../moved/limits.json; mv ../moved ../config"], { encoding: "utf8" }).includes("bad")) process.exit(1)`, breaks: { "config/limits.json": "bad" } } }),
  "a file the check moves": { files: {}, check: `import fs from "node:fs"; fs.renameSync("config/limits.json", "moved"); ${reads("moved").slice(24)}`, breaks: { "config/limits.json": "bad" } },
  "a file the check deletes": { files: {}, check: `import fs from "node:fs"; fs.unlinkSync("config/limits.json")`, breaks: { "config/limits.json": null } },
  "a folder the check moves, then lists": { files: {}, check: `import fs from "node:fs"; fs.renameSync("config", "moved"); if (fs.readdirSync("moved").length > 1) process.exit(1)`, breaks: { "config/new.json": "" } },
  "a file the check hard-links": { files: {}, check: `import fs from "node:fs"; fs.linkSync("config/limits.json", "linked"); ${reads("linked").slice(24)}`, breaks: { "config/limits.json": "bad" } },
  "a file the check hard-links outside, and removes": { files: {}, check: `import fs from "node:fs"; import os from "node:os"; const made = fs.mkdtempSync(os.tmpdir() + "/link-") + "/made"; fs.linkSync("config/limits.json", made); const text = fs.readFileSync(made, "utf8"); fs.unlinkSync(made); if (text.includes("bad")) process.exit(1)`, breaks: { "config/limits.json": "bad" } },
  "a file the check removes with Git": { files: {}, check: `import { execFileSync } from "node:child_process"; execFileSync("git", ["rm", "-q", "config/limits.json"], { stdio: "ignore" })`, breaks: { "config/limits.json": null } },
  "a file the check moves with Git": { files: {}, check: `import fs from "node:fs"; import { execFileSync } from "node:child_process"; execFileSync("git", ["mv", "config/limits.json", "moved"]); ${reads("moved").slice(24)}`, breaks: { "config/limits.json": "bad" } },
  "a folder the check empties and removes": { files: { "q/w.txt": "" }, check: `import fs from "node:fs"; fs.unlinkSync("q/w.txt"); fs.rmdirSync("q")`, breaks: { "q/new.txt": "" } },
  "nested folders the check empties and removes": { files: { "q/a/w.txt": "" }, check: `import fs from "node:fs"; fs.unlinkSync("q/a/w.txt"); fs.rmdirSync("q/a"); fs.rmdirSync("q")`, breaks: { "q/new.txt": "" } },
  "a folder the check removes after moving its file out": { files: { "q/w.txt": "" }, check: `import fs from "node:fs"; fs.renameSync("q/w.txt", "w.txt"); fs.rmdirSync("q")`, breaks: { "q/new.txt": "" } },
  "a folder the check removes and makes again": { files: { "q/w.txt": "" }, check: `import fs from "node:fs"; fs.unlinkSync("q/w.txt"); fs.rmdirSync("q"); fs.mkdirSync("q"); fs.writeFileSync("q/w.txt", "")`, breaks: { "q/new.txt": "" } },
  "a folder the check empties, then moves another over": { files: { "q/w.txt": "", "p/v.txt": "" }, check: `import fs from "node:fs"; fs.unlinkSync("q/w.txt"); fs.renameSync("p", "q")`, breaks: { "q/new.txt": "" } },
  "a file the check moves with Git, and commits": { files: {}, check: `import fs from "node:fs"; import { execFileSync } from "node:child_process"; const git = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { stdio: "ignore" }); git("mv", "config/limits.json", "moved"); git("commit", "-qm", "x"); if (fs.readFileSync("moved", "utf8").includes("bad")) process.exit(1)`, breaks: { "config/limits.json": "bad" } },
  "a file the check removes with Git, and commits": { files: {}, check: `import fs from "node:fs"; import { execFileSync } from "node:child_process"; const git = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { stdio: "ignore" }); git("rm", "-q", "config/limits.json"); git("commit", "-qm", "x")`, breaks: { "config/limits.json": null } },
  "a file the check moves away and back": { files: {}, check: `import fs from "node:fs"; fs.renameSync("config/limits.json", "moved"); const text = fs.readFileSync("moved", "utf8"); fs.renameSync("moved", "config/limits.json"); if (text.includes("bad")) process.exit(1)`, breaks: { "config/limits.json": "bad" } },
}
for (const [name, { files, check, breaks }] of Object.entries(cases)) test(`${name}: a commit that breaks what it leads to never lands on an earlier pass`, skip, async t => {
  const { first, commit, queue } = project(t, { ...base, ...files, "a.test.mjs": check })
  assert.equal(await queue(first), "passed")
  assert.equal(await queue(commit(breaks)), "failed")
})

/** The tracer here says which paths were made as folders, or as links (`RawTrace`). */
const tells = (what: "folders" | "links") => () => {
  const at = mkdtempSync(join(tmpdir(), "effect-ci-folders-")), { EFFECT_CI_TRACED: _, ...env } = process.env
  try {
    spawnSync(traceBinary()!, [join(at, "trace.json"), "mkdir", join(at, "made")], { env })
    return !!JSON.parse(readFileSync(join(at, "trace.json"), "utf8"))[what]
  } finally { rmSync(at, { recursive: true, force: true }) }
}
for (const [name, script, only] of [
  ["looks for a file below another file", `fs.existsSync("readme.txt/tsconfig.json")`, undefined],
  ["looks for a file below one it made and removed", `fs.mkdirSync("made"); fs.writeFileSync("made/probe.ts", ""); fs.existsSync("made/probe.ts/tsconfig.json"); fs.rmSync("made", { recursive: true })`, tells("links")],
  ["reads through a link it made and removed", `fs.symlinkSync("config", "made"); fs.readFileSync("made/limits.json"); fs.unlinkSync("made")`, tells("links")],
  ["looks below a folder it made and removed", `const made = fs.mkdtempSync("app/made-"); fs.mkdirSync(made + "/cache"); fs.readdirSync(made); fs.existsSync(made + "/cache/bin/node"); fs.rmSync(made, { recursive: true })`, tells("folders")],
] as const) test(`a check that ${name} is reused`, { skip: skip.skip || (only && !only() && "this tracer doesn't tell a folder from a link") }, async t => {
  const { first, commit, queue } = project(t, { ...base, "readme.txt": "", "a.test.mjs": `import fs from "node:fs"; ${script}` })
  assert.equal(await queue(first), "passed")
  assert.equal(await queue(commit({ "other/more.txt": "2" })), "reused")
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

test("a new branch that breaks what a link leads to never counts as passed on main", skip, async t => {
  const { first, commit, push } = project(t, { ...base, "app/config": { link: "../config" }, "a.test.mjs": reads("app/config/limits.json") })
  assert.equal(await push("main", first), "passed")
  assert.equal(await push("docs", commit({ "readme.md": "2" })), "reused")
  assert.equal(await push("feature", commit({ "config/limits.json": "bad" })), "failed")
})

test("a deploy that reads through a link asks again, and deploys, when what it leads to changed", skip, async t => {
  const { first, commit, deploy } = project(t, { ...base, "app/config": { link: "../config" },
    "a.test.mjs": `import fs from "node:fs"; const text = fs.readFileSync("app/config/limits.json", "utf8"); if (!process.env.APPROVED) process.exit(4); console.log("shipped", text)` })
  assert.equal(await deploy(first), "asked, shipped ok")
  assert.equal(await deploy(commit({ "readme.md": "2" })), "approved before")
  assert.equal(await deploy(commit({ "config/limits.json": "new" })), "asked, shipped new")
})

// Steps that passed before the question don't run again after the yes: only the attempt that asked read their files.
test("what a deploy read before its approval counts for its pass too", skip, async t => {
  const { first, commit, deploy } = project(t, { ...base,
    "a.test.mjs": `import fs from "node:fs"; if (!process.env.APPROVED) { fs.readFileSync("config/limits.json"); process.exit(4) } console.log("shipped")` })
  assert.equal(await deploy(first), "asked, shipped")
  assert.equal(await deploy(commit({ "config/limits.json": "new" })), "asked, shipped")
  assert.equal(await deploy(commit({ "readme.md": "2" })), "approved before")
})

test("an approval counts for another commit only when nothing can follow from it, a failure beside it too", skip, async (t) => {
  const step = (id: string): any => CI.step(id, function* (): any { yield* (yield* CI.workspace).exec(id) }), tests = step("tests"), deploy = step("deploy")
  const approve: any = CI.step("approve", function* (): any { yield* CI.approval({ title: "Ship?" }) })
  const marked = async (body: () => Generator<any, any, any>) => plannedChecks(JSON.parse(JSON.stringify(await planProgram({ default: CI.workflow("ci", body), tests, deploy, approve }, [], process.cwd()))))!.find(({ stepId }) => stepId === "approve")!.followed === true
  for (const [asks, body] of [
    [false, function* () { yield* CI.all([tests, approve]) }],
    [true, function* () { yield* approve; yield* deploy }],
    // The deploy is only asked for once the tests failed: the plan of the approved commit didn't show it.
    [true, function* () { const [ended] = yield* CI.all([Effect.exit(tests), approve]) as any; if (Exit.isFailure(ended as any)) yield* deploy }],
  ] as ReadonlyArray<readonly [boolean, () => Generator<any, any, any>]>) {
    const { first, commit, deploy: ship } = project(t, { ...base, "a.test.mjs": `${reads("config/limits.json")}; if (!process.env.APPROVED) process.exit(4); console.log("approved")` }), same = await marked(body)
    assert.equal(await ship(first, same), "asked, approved")
    assert.equal(await ship(commit({ "readme.md": "2" }), same), asks ? "asked, approved" : "approved before")
  }
})

for (const [name, script] of Object.entries({
  "moves": `fs.renameSync("config/limits.json", "used.json")`,
  "hard-links": `fs.linkSync("config/limits.json", "used.json")`,
  "copies through a hard link": `fs.linkSync("config/limits.json", "link"); fs.copyFileSync("link", "used.json"); fs.unlinkSync("link")`,
})) test(`a file an install script ${name} is an input of every check`, skip, async t => {
  const { first, commit, queue } = project(t, { ...base, "build.mjs": `import fs from "node:fs"; ${script}`, "a.test.mjs": reads("used.json") }, "node build.mjs")
  assert.equal(await queue(first), "passed")
  assert.equal(await queue(commit({ "readme.md": "2" })), "reused")
  assert.equal(await queue(commit({ "config/limits.json": "bad" })), "failed")
})

test("a check that moves, deletes, links and changes the rights of files is reused while they are unchanged", skip, async t => {
  const { first, commit, queue } = project(t, { ...base, "a.txt": "1", "b.txt": "1", "tool.sh": "", "a.test.mjs": `import fs from "node:fs"; fs.renameSync("config", "moved"); fs.unlinkSync("a.txt"); fs.linkSync("b.txt", "c.txt"); fs.chmodSync("tool.sh", 0o755)` })
  assert.equal(await queue(first), "passed")
  assert.equal(await queue(commit({ "readme.md": "2" })), "reused")
})

// A project's own image, or its setup, may put files into the checkout that no commit has.
for (const [name, script, install] of [
  ["moves", `fs.renameSync("made.json", "used.json")`, "true"],
  ["moves away and back", `fs.renameSync("made.json", "used.json"); fs.copyFileSync("used.json", "read.json"); fs.renameSync("used.json", "made.json"); fs.renameSync("read.json", "used.json")`, "true"],
  ["hard-links", `fs.linkSync("made.json", "used.json")`, "true"],
] as const) test(`a file from the install that a check ${name} is what the install read`, skip, async t => {
  const { first, commit, queue } = project(t, { ...base, ".gitignore": "node_modules\n.effect-ci\n*.json\n!config/*.json\n!package.json\n", "build.mjs": `import fs from "node:fs"; fs.writeFileSync("made.json", fs.readFileSync("config/limits.json"))`,
    "a.test.mjs": `import fs from "node:fs"; ${script}; if (fs.readFileSync("used.json", "utf8").includes("bad")) process.exit(1)` }, "node build.mjs")
  assert.equal(await queue(first), "passed")
  assert.equal(await queue(commit({ "readme.md": "2" })), "reused")
  assert.equal(await queue(commit({ "config/limits.json": "bad" })), "failed")
})

for (const [name, script] of Object.entries({
  "a file": `fs.renameSync("made.json", "used.json")`,
  "a file, and back": `fs.renameSync("made.json", "used.json"); fs.renameSync("used.json", "made.json")`,
  "a file in a folder of its own": `fs.renameSync("made", "used")`,
  "a file in a folder Git tracks": `fs.renameSync("config", "used"); fs.renameSync("used", "config")`,
})) test(`a check that moves ${name} that no commit has and no install made isn't reused`, skip, async t => {
  const { first, commit, queue } = project(t, { ...base, "a.test.mjs": `import fs from "node:fs"; ${script}` }, { found: { "made.json": "1", "made/a.json": "1", "config/local.json": "1" } })
  assert.equal(await queue(first), "passed")
  assert.equal(await queue(commit({ "readme.md": "2" })), "passed")
})

// Linux's own: what a trace names there. `mv --exchange` is newer than some machines' tools.
const exchange = (from: string, to: string) => `execFileSync("python3", ["-c", "import ctypes,sys; sys.exit(ctypes.CDLL(None).renameat2(-100, b'${from}', -100, b'${to}', 2) and 1)"]);`
for (const [name, script] of Object.entries({
  "exchanges two folders and back": `${exchange("config", "other")} const text = fs.readFileSync("other/limits.json", "utf8"); ${exchange("config", "other")}`,
  "exchanges a folder with a new one and back": `fs.mkdirSync("x"); ${exchange("x", "config")} const text = fs.readFileSync("x/limits.json", "utf8"); ${exchange("x", "config")} fs.rmdirSync("x");`,
  "exchanges two files and back": `fs.writeFileSync("x", ""); ${exchange("config/limits.json", "x")} const text = fs.readFileSync("x", "utf8"); ${exchange("config/limits.json", "x")} fs.unlinkSync("x");`,
  "reads through /proc/self/cwd": `const text = fs.readFileSync("/proc/self/cwd/config/limits.json", "utf8");`,
  "reads through /proc/self/cwd with cat": `const text = execFileSync("cat", ["/proc/self/cwd/config/limits.json"], { encoding: "utf8" });`,
})) {
  const files: Files = { ...base, "other/limits.json": "ok" }
  const linux = { skip: skip.skip || (process.platform !== "linux" && "linux only") }
  test(`a check that ${name} runs again when what it read there changed`, linux, async t => {
    const { first, commit, queue } = project(t, { ...files, "a.test.mjs": `import fs from "node:fs"; import { execFileSync } from "node:child_process"; ${script} if (text.includes("bad")) process.exit(1)` })
    assert.equal(await queue(first), "passed")
    assert.equal(await queue(commit({ "config/limits.json": "bad" })), "failed")
  })
  test(`an install script that ${name} makes what it read there an input of every check`, linux, async t => {
    const { first, commit, queue } = project(t, { ...files, "build.mjs": `import fs from "node:fs"; import { execFileSync } from "node:child_process"; ${script} fs.writeFileSync("used.json", text)`, "a.test.mjs": reads("used.json") }, "node build.mjs")
    assert.equal(await queue(first), "passed")
    assert.equal(await queue(commit({ "config/limits.json": "bad" })), "failed")
  })
}

test("a folder an install script empties and removes is an input of every check", skip, async t => {
  const { first, commit, queue } = project(t, { ...base, "q/w.txt": "", "build.mjs": `import fs from "node:fs"; fs.unlinkSync("q/w.txt"); let text = "ok"; try { fs.rmdirSync("q") } catch { text = "bad" }; fs.writeFileSync("used.json", text)`, "a.test.mjs": reads("used.json") }, "node build.mjs")
  assert.equal(await queue(first), "passed")
  assert.equal(await queue(commit({ "readme.md": "2" })), "reused")
  assert.equal(await queue(commit({ "q/new.txt": "" })), "failed")
})

// The tracer once wrote a name as Rust shows it (`it\'s`), which is no file of any commit: such a file could change unseen.
// On macOS, Git writes the accent another way than the check: hosts run Linux.
const oddNames = ["it's.txt", "it's here/plain.txt", ...process.platform === "darwin" ? [] : ["cafe\u0301.txt"], "a\nb.txt", "a\u0001b.txt", "a\u200bb.txt", 'say "hi".txt', "a\\'b.txt"]
for (const [index, name] of oddNames.entries()) {
  test(`a check reads a file named ${JSON.stringify(name)}: it runs again only when that changed`, skip, async t => {
    const { first, commit, queue } = project(t, { ...base, [name]: "ok", "a.test.mjs": reads(name) })
    assert.equal(await queue(first), "passed")
    assert.equal(await queue(commit({ "readme.md": "2" })), "reused")
    assert.equal(await queue(commit({ [name]: "bad" })), "failed")
  })
  if (index < 4) test(`an install reads a file named ${JSON.stringify(name)}: every check runs again when that changed`, skip, async t => {
    const { first, commit, queue } = project(t, { ...base, [name]: "ok", "build.mjs": `import fs from "node:fs"; fs.copyFileSync(${JSON.stringify(name)}, "used.json")`, "a.test.mjs": reads("used.json") }, "node build.mjs")
    assert.equal(await queue(first), "passed")
    assert.equal(await queue(commit({ "readme.md": "2" })), "reused")
    assert.equal(await queue(commit({ [name]: "bad" })), "failed")
  })
}

test("a check that lists a folder with an apostrophe in its name runs again when a file is added to it", skip, async t => {
  const { first, commit, queue } = project(t, { ...base, "it's/a.txt": "", "link": { link: "it's" }, "a.test.mjs": `import fs from "node:fs"; if (fs.readdirSync("link").length > 1) process.exit(1)` })
  assert.equal(await queue(first), "passed")
  assert.equal(await queue(commit({ "readme.md": "2" })), "reused")
  assert.equal(await queue(commit({ "it's/b.txt": "" })), "failed")
})

// "caf\xe9": no text says such a name, so nobody can tell whether it changed.
for (const [how, script] of Object.entries({
  "reads a file": `import fs from "node:fs"; const name = Buffer.from("636166e9", "hex"); fs.writeFileSync(name, ""); fs.readFileSync(name)`,
  "reads through a link to a file": `import fs from "node:fs"; const name = Buffer.from("636166e9", "hex"); fs.writeFileSync(name, "ok"); fs.symlinkSync(name, "link"); fs.readFileSync("link")`,
})) test(`a check that ${how} whose name isn't UTF-8 is never reused`, { skip: skip.skip || (process.platform !== "linux" && "macOS has no such names") }, async t => {
  const { first, commit, queue } = project(t, { ...base, "a.test.mjs": script })
  assert.equal(await queue(first), "passed")
  assert.equal(await queue(commit({ "readme.md": "2" })), "passed")
})
