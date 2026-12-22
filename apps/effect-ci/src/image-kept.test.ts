// A check that starts from its project's dependency image uses what is in it, to the end. On a live host every check
// removed the image's node_modules and downloaded it again, and none was reused for another commit. Here the image's
// own install, the host's step and the real CLI run one after another, with the settings the host gives each command.
import assert from "node:assert/strict"
import { execFileSync, spawn, spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { lockedInstall } from "@effect-ci/ci"
import { packageCacheEnvironment } from "@effect-ci/ci/internal"
import * as Supersede from "@effect-ci/ci/supersede"
import { traceBinary } from "@effect-ci/ci/trace"
import { BranchState, branchSupersede, reusedResult, runSuperseded, type SupersedeRun } from "../../../packages/cloudflare/src/branch-supersede.ts"
import { dependencyDockerfile, dependencyKey, type DependencySource } from "./dependency-image.ts"
import { projectInstall } from "./standalone-program.ts"

const bin = fileURLToPath(new URL("../../../packages/cli/src/effect-ci.ts", import.meta.url)), ci = new URL("../../../packages/ci/src/index.ts", import.meta.url).href
const storage = () => {
  const values = new Map<string, unknown>()
  return {
    get: async (key: string) => structuredClone(values.get(key)),
    put: async (key: string | object, value?: unknown) => { for (const [name, entry] of typeof key === "string" ? [[key, value] as const] : Object.entries(key)) values.set(name, structuredClone(entry)) },
    delete: async (keys: string | ReadonlyArray<string>) => { for (const name of [keys].flat()) values.delete(name) },
    list: async ({ prefix }: { prefix: string }) => new Map([...values].filter(([name]) => name.startsWith(prefix))),
  } as unknown as ConstructorParameters<typeof BranchState>[0]
}
const types: Readonly<Record<string, string>> = { "040000": "tree", "100644": "blob", "100755": "exec", "120000": "symlink" }

/** A registry with `@local/reader`, whose install script writes what the project's settings.txt says, and `@local/other`, with a
 * script no project here allows. Its own process: the test waits for each command it runs. */
const registry = async (t: { after: (clean: () => void) => void }, base: string) => {
  for (const [name, postinstall] of [["reader", "node -e \"fs.writeFileSync('out.mjs', 'export default ' + fs.readFileSync(process.env.INIT_CWD + '/settings.txt'))\""], ["other", "node -e 1"]] as const) {
    mkdirSync(join(base, name)); writeFileSync(join(base, name, "package.json"), JSON.stringify({ name: `@local/${name}`, version: "1.0.0", scripts: { postinstall } }))
    execFileSync("npm", ["pack", "--ignore-scripts", "--pack-destination", base], { cwd: join(base, name), stdio: "ignore" })
  }
  const server = spawn(process.execPath, ["-e", `const fs = require("node:fs"), http = require("node:http"), { createHash } = require("node:crypto")
    http.createServer((request, response) => {
      const name = /reader|other/.exec(request.url)[0], tarball = fs.readFileSync("local-" + name + "-1.0.0.tgz"), { port } = request.socket.address()
      if (request.url.endsWith(".tgz")) return response.end(tarball)
      response.setHeader("content-type", "application/json")
      response.end(JSON.stringify({ name: "@local/" + name, "dist-tags": { latest: "1.0.0" }, time: { created: "2020-01-01T00:00:00.000Z", modified: "2020-01-01T00:00:00.000Z", "1.0.0": "2020-01-01T00:00:00.000Z" }, versions: { "1.0.0": {
        ...JSON.parse(fs.readFileSync(name + "/package.json")), hasInstallScript: true, dist: { tarball: "http://127.0.0.1:" + port + "/@local/" + name + "/-/" + name + "-1.0.0.tgz", integrity: "sha512-" + createHash("sha512").update(tarball).digest("base64") } } } }))
    }).listen(0, "127.0.0.1", function () { console.log(this.address().port) })`], { cwd: base, stdio: ["ignore", "pipe", "inherit"] })
  t.after(() => server.kill())
  return new Promise<string>(resolve => server.stdout.once("data", port => resolve(`http://127.0.0.1:${String(port).trim()}/`)))
}

const kinds = { image: "a check keeps the image's node_modules", program: "a check has the program a workspace package's own install script builds",
  folder: "a check keeps the image's copy of a file: folder", reader: "a check has what a dependency's install script made of the project's own files", none: "without an image, a check keeps what the host installed" }
for (const kind of Object.keys(kinds) as ReadonlyArray<keyof typeof kinds>) for (const [manager, version] of [["pnpm", "11.25.0"], ["pnpm", "12.8.1"], ["npm", "11.0.0"]] as const) test(`${manager} ${version}: ${kinds[kind]}, runs no install script, and another commit reuses its pass`, { skip: !traceBinary() && "no tracer here" }, async t => {
  const program = kind === "program"
  const base = realpathSync(mkdtempSync(join(tmpdir(), "effect-ci-kept-"))), origin = join(base, "origin")
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const git = (...args: ReadonlyArray<string>) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd: origin, encoding: "utf8" }).trim()
  const commit = (files: Readonly<Record<string, string>>) => {
    for (const [path, text] of Object.entries(files)) { mkdirSync(dirname(join(origin, path)), { recursive: true }); writeFileSync(join(origin, path), text) }
    git("add", "-A"); git("commit", "-qm", "c", "--allow-empty")
    return git("rev-parse", "HEAD")
  }
  const local = kind === "reader" ? await registry(t, base) : undefined
  mkdirSync(origin); git("init", "-q", "-b", "main")
  // `prepare` as Husky and Vite+ write it: it asks Git for a setting, and Git reads HEAD to find the repository.
  commit({ "package.json": JSON.stringify({ name: "x", version: "1.0.0", private: true, type: "module", packageManager: `${manager}@${version}`,
    dependencies: { ms: manager === "pnpm" ? "catalog:" : "2.1.3", ...(program ? { lib: manager === "pnpm" ? "workspace:*" : "1.0.0" } : {}), ...(kind === "folder" ? { folder: "file:./folder" } : {}), ...(local ? { "@local/reader": "1.0.0", esbuild: "0.25.0" } : {}) }, ...(manager === "npm" ? { workspaces: ["lib"] } : {}), scripts: { preinstall: "echo preinstall >> ran.log", prepare: "git config --get core.hooksPath || true; echo prepare >> ran.log; cp AGENTS.md agents.txt", own: "node a.mjs" } }),
    // With an override from the catalog, pnpm 11 doesn't take its shortcut in a new checkout: it goes through the whole install.
    ...(manager === "pnpm" ? { "pnpm-workspace.yaml": `packages: [lib]\n${local ? "allowBuilds:\n  '@local/reader': true\n  esbuild: true\n" : ""}catalog:\n  ms: 2.1.3\noverrides:\n  ms: 'catalog:'\n` } : {}),
    // An install script's output that the check reads.
    "lib/package.json": JSON.stringify({ name: "lib", version: "1.0.0", ...(program ? { bin: { "lib-program": "built.mjs" } } : {}),
      scripts: { postinstall: "node -e \"fs.writeFileSync('built.mjs', '#!/usr/bin/env node\\nexport default 1', { mode: 0o755 })\"" } }),
    ...(kind === "folder" ? { "folder/package.json": JSON.stringify({ name: "folder", version: "1.0.0" }) } : {}),
    ...(local ? { ".npmrc": `@local:registry=${local}\n`, "settings.txt": "'one'" } : {}),
    "fixtures/a/node_modules/dep/index.mjs": "1", "AGENTS.md": "1", "readme.md": "1", ".gitignore": "agents.txt\nnode_modules\n!/fixtures/*/node_modules\n.effect-ci\nbuilt.mjs\nran.log\n", "a.mjs": "import ms from 'ms'; import built from './lib/built.mjs'; if (ms('1ms') !== built) process.exit(1)",
    ".agents/ci.ts": `import * as CI from ${JSON.stringify(ci)}\nexport const test = CI.step("test", function* () { const w = yield* CI.workspace; yield* w.exec("${program ? "node_modules/.bin/lib-program && " : ""}${manager} run own && node fixtures/a/node_modules/dep/index.mjs && cmp AGENTS.md agents.txt${local ? " && node -p '\\\"made \\\" + fs.readFileSync(\\\"node_modules/@local/reader/out.mjs\\\")' && node_modules/.bin/esbuild --version" : ""}") })\nexport default CI.workflow("ci", function* () { yield* test })\n` })
  execFileSync(manager, manager === "pnpm" ? ["install", "--lockfile-only"] : ["install", "--package-lock-only", "--ignore-scripts"], { cwd: origin, stdio: "ignore" })
  const first = commit({})
  const source = { readCommit: async (revision: string) => ({ treeHash: git("rev-parse", `${revision}^{tree}`) }),
    readTree: async (hash: string) => git("ls-tree", hash).split("\n").filter(Boolean).map(line => { const [meta, name] = line.split("\t") as [string, string]; return { name, type: types[meta.split(" ")[0]!]!, hash: meta.split(" ")[2]! } }),
    readBlob: async (hash: string) => new Response(git("cat-file", "blob", hash)) } as unknown as DependencySource
  let image = await dependencyKey(source, first, "1.0.0")
  assert.ok("key" in image, JSON.stringify(image))
  const { EFFECT_CI_TRACED: _, ...inherited } = process.env, objects = new Map<string, BranchState>()
  const namespace = { getByName: (name: string) => objects.get(name) ?? objects.set(name, Object.assign(new BranchState(storage()), { watch: async () => {}, unwatch: async () => {} })).get(name)! } as unknown as DurableObjectNamespace

  let printed = ""
  const push = async (revision: string) => {
    assert.ok("key" in image)
    const root = "/workspace/repository", check = { stepId: "test", root, cwd: root, commit: revision, run: `run ${revision}`,
      command: `EFFECT_CI_HOST_WORKSPACE=1 EFFECT_CI_INSTALL_TRACE=/workspace/.effect-ci-install.json '${process.execPath}' '${bin}' run test --format=text` }
    const options: SupersedeRun = { ...branchSupersede({ namespace, repository: "repo", ref: "refs/heads/topic", revision, defaultBranch: "main", environment: "image",
      changes: async (from, to) => Supersede.commitChanges(origin, from, to), landed: async () => [] })!, subscribe: async () => async () => {} }
    if (await reusedResult(options, check)) return "reused"
    // A Container started from the image: its paths, in a folder of this machine.
    const at = mkdtempSync(join(base, "container-")), workspace = join(at, "workspace"), directory = join(workspace, "repository"), home = join(at, "home")
    mkdirSync(directory, { recursive: true }); mkdirSync(home)
    const shell = (command: string, env: Readonly<Record<string, string>> = {}) => {
      const done = spawnSync("/bin/sh", ["-c", command.replaceAll("/workspace", workspace).replaceAll("/home/node", home).replaceAll("/mnt/source", origin).replaceAll("/tmp/lockfile-verified", join(at, "verified"))
        .replaceAll("/usr/local/bin/effect-ci-trace", traceBinary()!).replaceAll("date +%s%3N", "echo 0").replaceAll("sha256sum", "cksum")],
      { cwd: directory, encoding: "utf8", env: { ...inherited, HOME: home, AI_AGENT: "", ...env } })
      return { exitCode: done.status ?? 1, stdout: done.stdout, stderr: done.stderr }
    }
    const built = kind === "none" ? { exitCode: 0, stdout: "", stderr: "" } : shell(/DEPENDENCIES_NODE'\n([\s\S]*?)\nDEPENDENCIES_NODE/.exec(dependencyDockerfile(image))![1]!)
    assert.equal(built.exitCode, 0, built.stdout + built.stderr)
    rmSync(join(directory, ".git"), { recursive: true, force: true })
    for (const args of [["init", "-q"], ["fetch", "-q", origin, revision], ["checkout", "-q", "--force", "--detach", "FETCH_HEAD"]]) execFileSync("git", args, { cwd: directory })
    // An install that starts over writes a new file.
    const file = () => statSync(join(directory, "node_modules/ms/package.json")).ino, before = kind === "none" ? 0 : file()
    const ran = () => readFileSync(join(directory, "ran.log"), "utf8")
    const host = { ...packageCacheEnvironment, CI: "true", ...(kind === "none" ? {} : { EFFECT_CI_DEPENDENCY_KEY: image.key }) }
    const install = shell(projectInstall(lockedInstall[manager]), host)
    assert.equal(install.exitCode, 0, install.stdout + install.stderr)
    assert.match(install.stderr, program ? /installing here: an install script built a program that an install links/ : kind === "none" ? /installing here: this run has no project image/ : /dependencies: from the project's image/)
    const kept = file(), scripts = ran()
    if (kind === "image" || kind === "folder") assert.equal(kept, before, `the host's step replaced the image's node_modules: ${install.stdout}${install.stderr}`)
    if (!program) assert.equal(scripts, "preinstall\nprepare\n")
    assert.ok(!existsSync(join(directory, "lib/.effect-ci")), "the package manager's logs in a workspace package's folder")
    const { exitCode, stdout, stderr } = await runSuperseded(options, { ...check, interrupt: async () => {}, execute: async command => shell(command, host),
      readFile: async path => existsSync(join(directory, path)) ? readFileSync(join(directory, path), "utf8").replaceAll(workspace, "/workspace") : undefined })
    assert.equal(exitCode, 0, stdout + stderr)
    printed = stdout
    assert.ok(file() === kept, `the check replaced node_modules: ${stdout}${stderr}`)
    // The host's step ran them: here, what they read of Git's HEAD would count as the check's.
    assert.equal(ran(), scripts, `the check ran install scripts: ${stdout}${stderr}`)
    return "passed"
  }
  assert.equal(await push(first), "passed")
  assert.equal(await push(commit({ "readme.md": "2" })), "reused")
  assert.equal(await push(commit({ "a.mjs": "import ms from 'ms'; import built from './lib/built.mjs'; if (ms('1ms') !== built) process.exit(2)" })), "passed", "a file the check reads")
  // `prepare` reads AGENTS.md, as b2b-saas-starter's does: no new image for it, and the check has what the script made of this commit's.
  const other = commit({ "AGENTS.md": "2" })
  assert.deepEqual(await dependencyKey(source, other, "1.0.0"), image)
  assert.equal(await push(other), "passed")
  if (!local) return
  assert.match(printed, /made export default 'one'/)
  const settings = commit({ "settings.txt": "'two'" })
  assert.deepEqual(await dependencyKey(source, settings, "1.0.0"), image)
  assert.equal(await push(settings), "passed", "another commit's file: never the pass, or the output, of the one before")
  assert.match(printed, /made export default 'two'/)
  if (manager !== "pnpm") return
  // pnpm 11+ fails an install with a script no one allowed or denied. An image must not hide that.
  const manifest = JSON.parse(readFileSync(join(origin, "package.json"), "utf8"))
  writeFileSync(join(origin, "package.json"), JSON.stringify({ ...manifest, dependencies: { ...manifest.dependencies, "@local/other": "1.0.0" } }))
  execFileSync("pnpm", ["install", "--lockfile-only", "--no-frozen-lockfile"], { cwd: origin, stdio: "ignore" })
  const undecided = commit({})
  image = await dependencyKey(source, undecided, "1.0.0")
  await assert.rejects(push(undecided), /no one allowed or denied the install scripts of @local\/other@1\.0\.0/)
})
