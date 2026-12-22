// `export default build`, a step instead of a workflow, is an easy mistake: the error shows the right form.
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { localRunEnv } from "../../ci/src/local-run-env.test-support.ts"

for (const [code, shown] of [
  ['export const compile = CI.step("compile", function* () {})\nexport default compile', "compile"],
  ['export default CI.step("ship it", function* () {})', 'CI.step("ship it", …)'],
  ['export default CI.all([CI.step("a", function* () {})])', "…"],
  ['export default [CI.step("b", function* () {})]', "…"],
  ['export default function* () { yield* CI.step("c", function* () {}) }', "…"],
] as const) test(`a ci.ts whose default export is no workflow says to use CI.on: ${code}`, t => {
  const root = mkdtempSync(join(tmpdir(), "effect-ci-default-export-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, ".agents"))
  writeFileSync(join(root, "package.json"), "{}")
  writeFileSync(join(root, ".agents/ci.ts"), `import * as CI from "@effect-ci/ci"
${code}
`)
  const { status, stdout, stderr } = spawnSync(process.execPath, [fileURLToPath(new URL("effect-ci.ts", import.meta.url)), "run", "--format=text"],
    { cwd: root, encoding: "utf8", env: { ...localRunEnv(), AI_AGENT: "", EFFECT_CI_REMOTE_URL: "", NODE_TEST_CONTEXT: undefined } })
  assert.equal(status, 2, stdout + stderr)
  assert.ok((stdout + stderr).includes(`ci.ts must default-export a workflow, which says when it runs:\n\n  export default CI.on(["Push"], ${shown})\n`), stdout + stderr)
})
