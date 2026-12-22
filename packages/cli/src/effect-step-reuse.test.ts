// A step whose body is an Effect, not a function, is reused like any other: by the command it runs.
import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { localRunEnv } from "../../ci/src/local-run-env.test-support.ts"
import { traceBinary } from "../../ci/src/trace.ts"

const ci = fileURLToPath(new URL("../../ci/src/index.ts", import.meta.url))
const cli = fileURLToPath(new URL("effect-ci.ts", import.meta.url))
const skip = !traceBinary() && "no effect-ci-trace for this platform"

/** examples/node-npm as a project of its own, in Git. */
const nodeNpm = () => {
  const root = mkdtempSync(join(tmpdir(), "effect-ci-node-npm-"))
  cpSync(fileURLToPath(new URL("../../../examples/node-npm/", import.meta.url)), root,
    { recursive: true, filter: path => !/\/(node_modules|dist|\.effect-ci)$/.test(path) })
  const edit = (path: string, change: (text: string) => string) => {
    const before = readFileSync(join(root, path), "utf8"), after = change(before)
    assert.notEqual(after, before, path)
    writeFileSync(join(root, path), after)
  }
  for (const path of [".agents/ci.ts", ".agents/ci/actions.ts"]) edit(path, text => text.replace('"@effect-ci/ci"', JSON.stringify(ci)))
  writeFileSync(join(root, ".gitignore"), "node_modules/\ndist/\n.effect-ci/\n")
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=CI", "-c", "user.email=ci@example.com", ...args], { cwd: root })
  git("init", "-q", "-b", "main")
  git("add", "-A")
  git("commit", "-qm", "one")
  return {
    edit,
    /** Runs the workflow: the steps that were reused, and what it said. */
    run: (env: Readonly<Record<string, string>> = {}) => {
      const result = spawnSync(process.execPath, [cli, "run", "--format=text", "-v"], {
        cwd: root, encoding: "utf8", env: { ...localRunEnv(), NODE_TEST_CONTEXT: undefined, AI_AGENT: "", EFFECT_CI_REMOTE_URL: "", ...env },
      })
      const output = result.stdout + result.stderr
      assert.equal(result.status, 0, output)
      return { reused: ["lint", "test", "build"].filter(step => new RegExp(`(^|\\s)${step} ⚡ cached`, "m").test(output)), output }
    },
    [Symbol.dispose]: () => rmSync(root, { recursive: true, force: true }),
  }
}

test("examples/node-npm: nothing changed, so its steps are reused; a changed command runs again", { skip }, () => {
  using at = nodeNpm()
  assert.deepEqual(at.run().reused, [])
  // `node --test` lists the project's folder, where the first build made dist/: that once, it runs again.
  const again = at.run()
  assert.deepEqual(again.reused, ["lint", "build"], again.output)
  assert.deepEqual(at.run().reused, ["lint", "test", "build"])
  // The same workflow file and step: only the command it is given differs.
  at.edit(".agents/ci.ts", text => text.replace('workspace.exec("npm test")', "workspace.exec(`npm test${process.env.ONLY ? ` -- --test-name-pattern=${process.env.ONLY}` : \"\"}`)"))
  at.run()
  assert.deepEqual(at.run().reused, ["lint", "test", "build"])
  const marked = at.run({ ONLY: "." })
  assert.deepEqual(marked.reused, ["lint", "build"], marked.output)
})

test("a step whose Effect can't say what it runs is never reused, and says why", { skip }, () => {
  using at = nodeNpm()
  at.edit(".agents/ci.ts", text => text.replace('workspace.exec("npm run lint")', 'Effect.asVoid(workspace.exec("npm run lint"))')
    .replace("import * as CI", `import * as Effect from ${JSON.stringify(fileURLToPath(import.meta.resolve("effect/Effect")))}\nimport * as CI`))
  at.run()
  at.run()
  const { reused, output } = at.run()
  assert.deepEqual(reused, ["test", "build"], output)
  assert.match(output, /\[lint\] lint: not cached: .*function\* \(\) \{ … \}/)
})

test("a command in the workflow itself is reused like a step, and one in another folder is another command", { skip }, () => {
  using at = nodeNpm()
  at.edit(".agents/ci.ts", text => text.replace('yield* CI.step("lint", workspace.exec("npm run lint"))',
    'yield* CI.step("lint", workspace.directory(process.env.FOLDER ?? "src").exec("ls"))\n  yield* workspace.exec("cat src/index.js")'))
  at.run()
  const { reused, output } = at.run()
  assert.ok(reused.includes("lint") && /cat src\/index\.js ⚡ cached/.test(output), output)
  const other = at.run({ FOLDER: "test" })
  assert.ok(!other.reused.includes("lint") && /index\.test\.js/.test(other.output), other.output)
})
