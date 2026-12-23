// examples/node-npm as a project of its own: a second run with nothing changed runs none of its scripts.
import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { localRunEnv } from "../../ci/src/local-run-env.test-support.ts"
import { traceBinary } from "../../ci/src/trace.ts"

const cli = fileURLToPath(new URL("effect-ci.ts", import.meta.url))
const skip = !traceBinary() && "no effect-ci-trace for this platform"

test("examples/node-npm runs once; a step whose body is an Effect says why it isn't reused", { skip }, t => {
  const root = mkdtempSync(join(tmpdir(), "effect-ci-node-npm-")), workflow = join(root, ".agents/ci.ts")
  t.after(() => rmSync(root, { recursive: true, force: true }))
  cpSync(fileURLToPath(new URL("../../../examples/node-npm/", import.meta.url)), root,
    { recursive: true, filter: path => !/\/(node_modules|dist|\.effect-ci)$/.test(path) })
  writeFileSync(join(root, ".gitignore"), "node_modules/\ndist/\n.effect-ci/\n")
  for (const args of [["init", "-q", "-b", "main"], ["add", "-A"], ["-c", "user.name=CI", "-c", "user.email=ci@example.com", "commit", "-qm", "one"]])
    execFileSync("git", args, { cwd: root })
  /** The scripts that were reused, and everything it said. */
  const run = () => {
    const result = spawnSync(process.execPath, [cli, "run", "--format=text", "-v"], {
      cwd: root, encoding: "utf8", env: { ...localRunEnv(), AI_AGENT: "", EFFECT_CI_REMOTE_URL: "", NODE_TEST_CONTEXT: undefined },
    })
    const output = result.stdout + result.stderr
    assert.equal(result.status, 0, output)
    return { reused: ["lint", "test", "build"].filter(step => output.includes(`↺ ${step}  reused\n`)), output }
  }
  assert.deepEqual(run().reused, [])
  // `node --test` lists the project's folder, where the first build may have made dist/ after it.
  run()
  const again = run()
  assert.deepEqual(again.reused, ["lint", "test", "build"], again.output)

  writeFileSync(workflow, readFileSync(workflow, "utf8").replace(/CI\.step\("lint", function\* \(\) \{[^]*?\n\}\)/,
    'CI.step("lint", Effect.flatMap(CI.workspace, (workspace) => workspace.exec("npm run lint")))').replace("import", 'import * as Effect from "effect/Effect"\nimport'))
  run()
  const effect = run()
  assert.deepEqual(effect.reused, ["test", "build"], effect.output)
  assert.match(effect.output, /lint: not cached: its body is an Effect, .*write it as function\* \(\) \{ … \}/)
})
