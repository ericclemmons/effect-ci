// On a host the dependencies are there before a check starts. A step that asks for the same install again doesn't start it,
// unless something the first one read or made isn't as it was. A stand-in pnpm counts how often it is started.
import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

const bin = fileURLToPath(new URL("./effect-ci.ts", import.meta.url)), ci = new URL("../../ci/src/index.ts", import.meta.url).href
const install = "pnpm install --frozen-lockfile"

/** How often a step with `code` before its install starts it. */
const installs = (code: string, trace: object = {}) => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "effect-ci-host-install-"))), root = join(base, "repo")
  try {
    for (const folder of ["bin", "repo/.agents", "repo/node_modules"]) mkdirSync(join(base, folder), { recursive: true })
    writeFileSync(join(base, "bin/pnpm"), `#!/bin/sh\ncase "$1" in install) echo >> '${base}/starts';; esac\n`, { mode: 0o755 })
    const write = (path: string, text: string) => writeFileSync(join(root, path), text)
    write("package.json", JSON.stringify({ name: "x", private: true, packageManager: "pnpm@11.0.0", dependencies: { ms: "2" } }))
    write("pnpm-lock.yaml", "a\n"); write(".gitignore", "node_modules\n.effect-ci\n")
    write(".agents/ci.ts", `import * as CI from ${JSON.stringify(ci)}
import * as fs from "node:fs"
export const test = CI.step("test", function* () { const w = yield* (yield* CI.Source).checkout(); ${code}; yield* w.exec(${JSON.stringify(install)}) })
export default CI.workflow("ci", function* () { yield* test })\n`)
    for (const args of [["init", "-qb", "main"], ["add", "-A"], ["commit", "-qm", "1"]]) execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd: root, stdio: "ignore" })
    // What the host's install leaves (standalone-program.ts projectInstall): it looked for both settings.
    const reads = [".git/HEAD", ".npmrc", "node_modules/.installed", "package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml"].map(path => join(root, path))
    writeFileSync(join(base, ".effect-ci-install.json"), JSON.stringify({ scripts: [{ cwd: root, reads, readDirs: [root], writes: [] }], links: {}, ...trace }))
    writeFileSync(join(base, ".effect-ci-installed"), `${install}\n${root}\nnode_modules\n`)
    const { EFFECT_CI_TRACED: _, ...env } = process.env
    const { status, stdout, stderr } = spawnSync(process.execPath, [bin, "run", "--format=text"], { cwd: root, encoding: "utf8",
      env: { ...env, PATH: `${join(base, "bin")}:${process.env.PATH}`, EFFECT_CI_HOST_WORKSPACE: "1", EFFECT_CI_INSTALL_TRACE: join(base, ".effect-ci-install.json") } })
    assert.equal(status, 0, stdout + stderr)
    return existsSync(join(base, "starts")) ? readFileSync(join(base, "starts"), "utf8").length : 0
  } finally { rmSync(base, { recursive: true, force: true }) }
}

test("a step's install that the host just did isn't started, unless the step's code changed something it read or made", () => {
  assert.equal(installs("fs.writeFileSync(w.cwd + '/notes.txt', '1')"), 0, "nothing of the install's")
  assert.equal(installs("fs.rmSync(w.cwd + '/node_modules', { recursive: true })"), 1, "node_modules is gone")
  assert.equal(installs("fs.writeFileSync(w.cwd + '/.npmrc', 'node-linker=hoisted')"), 1, "a new setting")
  assert.equal(installs("fs.writeFileSync(w.cwd + '/pnpm-workspace.yaml', 'nodeLinker: hoisted')"), 1, "a new setting of pnpm's")
  assert.equal(installs("fs.appendFileSync(w.cwd + '/package.json', ' ')"), 1, "its manifest")
  assert.equal(installs("yield* w.exec('true')"), 1, "a command ran before it")
  assert.equal(installs("", { untraced: "can't be traced" }), 1, "nobody knows what the first one read")
})
