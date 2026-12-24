// A check that starts from its project's dependency image uses what is in it, to the end. On a live host every check
// removed the image's node_modules and downloaded it again, and none was reused for another commit. Here the image's
// own install, the host's step and the real CLI run one after another, with the settings the host gives each command.
import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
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
import { useImageInstall } from "../../../packages/cloudflare/src/source-checkout.ts"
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

/** On a Mac these run Git, pnpm 11's `xattr` and the CLI's `ps`: with any of them, nothing is reused. A host's checks run on Linux. */
const hidden = process.platform === "darwin" && "macOS hides what this install and check read"
for (const program of [false, true]) for (const [manager, version] of [["pnpm", "11.25.0"], ["pnpm", "12.8.1"],
  // A first `npm ci` links no program that a script of the workspace builds after it.
  ...(program ? [] : [["npm", "11.0.0"] as const])] as const) test(`${manager} ${version}: ${program
  ? "a check has the program a workspace package's own install script builds" : "a check keeps the image's node_modules"}, and another commit reuses its pass`, { skip: !traceBinary() ? "no tracer here" : hidden }, async t => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "effect-ci-kept-"))), origin = join(base, "origin")
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const git = (...args: ReadonlyArray<string>) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd: origin, encoding: "utf8" }).trim()
  const commit = (files: Readonly<Record<string, string>>) => {
    for (const [path, text] of Object.entries(files)) { mkdirSync(dirname(join(origin, path)), { recursive: true }); writeFileSync(join(origin, path), text) }
    git("add", "-A"); git("commit", "-qm", "c", "--allow-empty")
    return git("rev-parse", "HEAD")
  }
  // The host's CLI in its Container (check-reads-main.ts, image-install-main.ts).
  const cli = join(base, "cli"); mkdirSync(cli)
  writeFileSync(join(cli, "effect-ci"), "#!/bin/sh\nexit 1\n", { mode: 0o755 })
  for (const file of ["check-reads-main", "image-install-main"]) writeFileSync(join(cli, `${file}.js`), `import(${JSON.stringify(new URL(`../../../packages/cloudflare/src/${file}.ts`, import.meta.url).href)})`)
  const nodes = join(base, "nodes")
  writeFileSync(join(cli, "project-node-main.js"), `require("fs").writeFileSync(${JSON.stringify(nodes)}, "")`)
  // Says when the package manager is started. A shell script here couldn't be traced on a Mac.
  const starts = join(base, "starts"), real = execFileSync("/bin/sh", ["-c", `command -v ${manager}`], { encoding: "utf8" }).trim()
  writeFileSync(join(cli, manager), `#!${process.execPath}
require("fs").appendFileSync(${JSON.stringify(starts)}, process.argv.slice(2).join(" ") + "\\n")
process.exit(require("child_process").spawnSync(${JSON.stringify(real)}, process.argv.slice(2), { stdio: "inherit" }).status)`, { mode: 0o755 })
  mkdirSync(origin); git("init", "-q", "-b", "main")
  // `prepare` as Husky and Vite+ write it: it asks Git for a setting, and Git reads HEAD to find the repository.
  commit({ "package.json": JSON.stringify({ name: "x", version: "1.0.0", private: true, type: "module", packageManager: `${manager}@${version}`,
    dependencies: { ms: manager === "pnpm" ? "catalog:" : "2.1.3", ...(program ? { lib: manager === "pnpm" ? "workspace:*" : "1.0.0" } : {}) }, ...(manager === "npm" ? { workspaces: ["lib"] } : {}), scripts: { prepare: "git config --get core.hooksPath || true" } }),
    // With an override from the catalog, pnpm 11 doesn't take its shortcut in a new checkout: it goes through the whole install.
    ...(manager === "pnpm" ? { "pnpm-workspace.yaml": "packages: [lib]\ncatalog:\n  ms: 2.1.3\noverrides:\n  ms: 'catalog:'\n" } : {}),
    // An install script's output that the check reads. With `program`, the check asks for its install again itself.
    "lib/package.json": JSON.stringify({ name: "lib", version: "1.0.0", ...(program ? { bin: { "lib-program": "built.mjs" } } : {}),
      scripts: { postinstall: "node -e \"fs.writeFileSync('built.mjs', '#!/usr/bin/env node\\nexport default 1', { mode: 0o755 })\"" } }),
    "fixtures/a/node_modules/dep/index.mjs": "1", "readme.md": "1", ".gitignore": "node_modules\n!/fixtures/*/node_modules\n.effect-ci\nbuilt.mjs\n", "a.mjs": "import ms from 'ms'; import built from './lib/built.mjs'; if (ms('1ms') !== built) process.exit(1)",
    ".agents/ci.ts": `import * as CI from ${JSON.stringify(ci)}\nexport const test = CI.step("test", function* () { const w = yield* CI.workspace; ${program ? `yield* w.exec("${lockedInstall[manager]}"); ` : ""}yield* w.exec("${program ? "node_modules/.bin/lib-program && " : ""}node a.mjs && node fixtures/a/node_modules/dep/index.mjs") })\nexport default CI.workflow("ci", function* () { yield* test })\n` })
  execFileSync(manager, manager === "pnpm" ? ["install", "--lockfile-only"] : ["install", "--package-lock-only", "--ignore-scripts"], { cwd: origin, stdio: "ignore" })
  const first = commit({})
  const source = { readCommit: async (revision: string) => ({ treeHash: git("rev-parse", `${revision}^{tree}`) }),
    readTree: async (hash: string) => git("ls-tree", hash).split("\n").filter(Boolean).map(line => { const [meta, name] = line.split("\t") as [string, string]; return { name, type: types[meta.split(" ")[0]!]!, hash: meta.split(" ")[2]! } }) } as unknown as DependencySource
  const image = await dependencyKey(source, first, "1.0.0")
  assert.ok("key" in image, JSON.stringify(image))
  const { EFFECT_CI_TRACED: _, ...inherited } = process.env, objects = new Map<string, BranchState>()
  const namespace = { getByName: (name: string) => objects.get(name) ?? objects.set(name, Object.assign(new BranchState(storage()), { watch: async () => {}, unwatch: async () => {} })).get(name)! } as unknown as DurableObjectNamespace

  /** How it ended, and how often it started the package manager. */
  const push = async (revision: string, fits = true) => {
    const root = "/workspace/repository", check = { stepId: "test", root, cwd: root, commit: revision, run: `run ${revision}`,
      command: `EFFECT_CI_HOST_WORKSPACE=1 EFFECT_CI_INSTALL_TRACE=/workspace/.effect-ci-install.json '${process.execPath}' the-cli run test --format=text` }
    const options: SupersedeRun = { ...branchSupersede({ namespace, repository: "repo", ref: "refs/heads/topic", revision, defaultBranch: "main", environment: "image",
      changes: async (from, to) => Supersede.commitChanges(origin, from, to), landed: async () => [] })!, subscribe: async () => async () => {} }
    if (await reusedResult(options, check)) return "reused"
    // A Container started from the image: its paths, in a folder of this machine.
    const at = mkdtempSync(join(base, "container-")), workspace = join(at, "workspace"), directory = join(workspace, "repository"), home = join(at, "home")
    mkdirSync(directory, { recursive: true }); mkdirSync(home)
    const shell = (command: string, env: Readonly<Record<string, string>> = {}) => {
      const done = spawnSync("/bin/sh", ["-c", command.replaceAll("/workspace", workspace).replaceAll("/home/node", home).replaceAll("/mnt/source", origin).replaceAll("/usr/local/bin/effect-ci-trace", traceBinary()!).replaceAll("the-cli", `'${bin}'`).replaceAll("date +%s%3N", "echo 0").replaceAll("sha256sum", "cksum")],
      { cwd: directory, encoding: "utf8", env: { ...inherited, HOME: home, AI_AGENT: "", PATH: `${cli}:${process.env.PATH}`, ...env } })
      return { exitCode: done.status ?? 1, stdout: done.stdout, stderr: done.stderr }
    }
    const built = shell(/DEPENDENCIES_NODE'\n([\s\S]*?)\nDEPENDENCIES_NODE/.exec(dependencyDockerfile(image, lockedInstall[manager]))![1]!.replace("cp -R /mnt/source/. .", `git -C /mnt/source archive ${first} | tar -x`))
    assert.equal(built.exitCode, 0, built.stdout + built.stderr)
    for (const args of [["init", "-q"], ["fetch", "-q", origin, revision], ["checkout", "-q", "--force", "--detach", "FETCH_HEAD"]]) execFileSync("git", args, { cwd: directory })
    const used = shell(useImageInstall.replace('"$@"', '"$PWD"'))
    assert.equal(used.exitCode, 0, used.stderr)
    // An install that starts over writes a new file.
    const file = () => statSync(join(directory, "node_modules/ms/package.json"), { throwIfNoEntry: false })?.ino, before = file()
    rmSync(starts, { force: true }); rmSync(nodes, { force: true })
    const host = { ...packageCacheEnvironment, CI: "true", EFFECT_CI_DEPENDENCY_KEY: image.key }
    const install = shell(projectInstall(lockedInstall[manager]), host)
    assert.equal(install.exitCode, 0, install.stdout + install.stderr)
    assert.match(install.stderr, fits ? /dependencies: from the project's image/ : /dependencies: installing here/)
    assert.equal(existsSync(nodes), !fits, "which Node.js the project names is among what the image's install read")
    const { exitCode, stdout, stderr } = await runSuperseded(options, { ...check, interrupt: async () => {}, execute: async command => shell(command, host),
      readFile: async path => existsSync(join(directory, path)) ? readFileSync(join(directory, path), "utf8").replaceAll(workspace, "/workspace") : undefined })
    assert.equal(exitCode, 0, stdout + stderr)
    assert.ok(!fits || file() === before, `the check replaced the image's node_modules: ${install.stdout}${stdout}${stderr}`)
    // The host's step ran it: here, its read of Git's HEAD would count as the check's.
    assert.doesNotMatch(stdout + stderr, /core\.hooksPath/)
    return `passed, ${existsSync(starts) ? readFileSync(starts, "utf8").trim().split("\n").length : 0} installs`
  }
  assert.equal(await push(first), "passed, 0 installs")
  assert.equal(await push(commit({ "readme.md": "2" })), "reused")
  assert.equal(await push(commit({ "a.mjs": "import ms from 'ms'; import built from './lib/built.mjs'; if (ms('1ms') !== built) process.exit(2)" })), "passed, 0 installs", "a file the check reads")
  // Only the install reads the lockfile.
  const lockfile = manager === "pnpm" ? "pnpm-lock.yaml" : "package-lock.json"
  assert.equal(await push(commit({ [lockfile]: `${readFileSync(join(origin, lockfile), "utf8")}\n` }), false), "passed, 1 installs", "the lockfile changed")
})
