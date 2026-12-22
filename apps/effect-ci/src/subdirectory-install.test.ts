// A project in a subdirectory without a lockfile of its own: the host installs its part of the repository's
// workspace, and its check uses that. The host's own program and the real CLI, on this machine.
import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import * as CI from "@effect-ci/ci"
import { packageCacheEnvironment } from "@effect-ci/ci/internal"
import { traceBinary } from "@effect-ci/ci/trace"
import * as Effect from "effect/Effect"
import { standaloneProgram } from "./standalone-program.ts"

const cli = fileURLToPath(new URL("../../../packages/cli/src/hosted.ts", import.meta.url)), ci = new URL("../../../packages/ci/src/index.ts", import.meta.url).href

// `named`: its own package.json names the package manager too, so the host installs from its folder.
// `outside`: the root's workspace doesn't include it, and the root has another version of its dependency. No lockfile
// says how to install it: npm does (a `pnpm run` there would install again, its own way).
const cases = [["pnpm", "11.25.0"], ["pnpm", "12.8.1"], ["npm", "11.0.0"], ["pnpm", "11.25.0", "named"], ["pnpm", "12.8.1", "named"], ["pnpm", "11.25.0", "outside"], ["pnpm", "12.8.1", "outside"], ["npm", "11.0.0", "outside"],
  // In a folder with the name of a dependency in the root's lockfile.
  ["pnpm", "11.25.0", "outside", "ms"], ["pnpm", "12.8.1", "outside", "ms"], ["npm", "11.0.0", "outside", "ms"], ["pnpm", "11.25.0", undefined, "ms"], ["npm", "11.0.0", undefined, "ms"]] as const
for (const [manager, version, kind, folder = "apps/web"] of cases) test(`${manager} ${version}${kind ? `, ${{ named: "named by the project", outside: "not in the root's workspace" }[kind]}` : ""}${folder === "ms" ? ", in ms/" : ""}: a check in a subdirectory uses what the host installed there, and installs nothing`, { skip: !traceBinary() && "no tracer here" }, async t => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "effect-ci-subdirectory-"))), workspace = join(base, "workspace"), repository = join(workspace, "repository")
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const named = kind === "named", outside = kind === "outside", own = manager === "pnpm" ? "workspace:*" : "1.0.0"
  const files: Record<string, string> = {
    "package.json": JSON.stringify({ name: "x", version: "1.0.0", private: true, packageManager: `${manager}@${version}`, dependencies: { ms: "2.1.3" }, scripts: { preinstall: "echo root >> ran.log" }, ...(manager === "npm" ? { workspaces: [...(outside ? [] : [folder]), "lib"] } : {}) }),
    ...(manager === "pnpm" ? { "pnpm-workspace.yaml": outside ? "packages: [lib]\n" : "packages: [" + folder + ", lib]\n" } : {}),
    "lib/package.json": JSON.stringify({ name: "lib", version: "1.0.0", type: "module", exports: "./index.mjs", dependencies: { ms: "2.1.3" }, scripts: { postinstall: "echo lib >> ran.log" } }),
    "lib/index.mjs": "export { default } from 'ms'",
    [`${folder}/package.json`]: JSON.stringify({ name: "web", version: "1.0.0", ...(named ? { packageManager: `${manager}@${version}` } : {}), type: "module", dependencies: outside ? { ms: "2.1.2" } : { lib: own }, scripts: { postinstall: "echo web >> ran.log", own: "node use.mjs" } }),
    [`${folder}/use.mjs`]: outside ? "import { createRequire } from 'node:module'; if (createRequire(import.meta.url)('ms/package.json').version !== '2.1.2') process.exit(1)"
      : "import ms from 'lib'; if (ms('1ms') !== 1) process.exit(1)",
    [`${folder}/.agents/ci.ts`]: `import * as CI from ${JSON.stringify(ci)}\nexport const test = CI.step("test", function* () { const w = yield* CI.workspace; yield* w.exec("node use.mjs && ${outside ? "npm" : manager} run own") })\nexport default CI.workflow("ci", function* () { yield* test })\n`,
    ".gitignore": "node_modules\n.effect-ci\nran.log\n",
  }
  for (const [path, text] of Object.entries(files)) { mkdirSync(dirname(join(repository, path)), { recursive: true }); writeFileSync(join(repository, path), text) }
  const git = (...args: ReadonlyArray<string>) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd: repository, encoding: "utf8" })
  execFileSync(manager, manager === "pnpm" ? ["install", "--lockfile-only"] : ["install", "--package-lock-only", "--ignore-scripts"], { cwd: repository, stdio: "ignore" })
  git("init", "-q"); git("add", "-A"); git("commit", "-qm", "one")
  const { EFFECT_CI_TRACED: _, ...inherited } = process.env, home = join(base, "home")
  mkdirSync(home)
  /** What the host's install left, to compare with after the check. */
  const state = () => ({ ran: ["", "lib/", `${folder}/`].map(path => existsSync(join(repository, path, "ran.log")) ? readFileSync(join(repository, path, "ran.log"), "utf8") : ""),
    link: statSync(join(repository, outside ? `${folder}/node_modules/.package-lock.json` : manager === "pnpm" ? "node_modules/.modules.yaml" : "node_modules/.package-lock.json")).mtimeMs })
  let installed: ReturnType<typeof state> | undefined, printed = ""
  await CI.runPromise(standaloneProgram(folder).workflow, { output: "silent", ci: true,
    source: { checkout: Effect.sync(() => CI.Workspace.local(repository)) },
    workspaceFileSystem: {
      readFile: ({ cwd }, path) => Effect.sync(() => { try { return readFileSync(join(cwd, path), "utf8") } catch { return undefined } }),
      exists: ({ cwd }, path) => Effect.sync(() => existsSync(join(cwd, path))),
    },
    executor: { execute: ({ command, workspace: { cwd } }) => Effect.sync(() => {
      const check = command.includes("$r run")
      if (check) installed = state()
      const done = spawnSync("/bin/sh", ["-c", command.replaceAll("/workspace", workspace).replaceAll("/home/node", home).replaceAll("/opt/effect-ci/src/hosted.ts", cli)
        .replaceAll("/usr/local/bin/effect-ci-trace", traceBinary()!).replaceAll("date +%s%3N", "echo 0").replaceAll("sha256sum", "cksum")],
        { cwd, encoding: "utf8", env: { ...inherited, ...packageCacheEnvironment, HOME: home, AI_AGENT: "", CI: "true" } })
      if (check || done.status) printed += done.stdout + done.stderr
      return { exitCode: done.status ?? 1, stdout: done.stdout, stderr: done.stderr }
    }) },
  }).catch(error => assert.fail(`${error}\n${printed}`))
  assert.ok(installed && printed.includes("test"), printed)
  // pnpm installs only what the project needs: nothing of the root's workspace, when it isn't in it.
  assert.deepEqual(installed.ran, outside && manager === "pnpm" ? ["", "", "web\n"] : ["root\n", "lib\n", "web\n"], printed)
  assert.deepEqual(state(), installed, printed)
  assert.equal(git("status", "--porcelain"), "", "the check wrote a lockfile of its own")
})
