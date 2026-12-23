// A package script that mixes a cached Vite+ task into another command: Vite+ 1.9 and earlier
// can't trace the task (voidzero-dev/vite-task#1045), so the run says why in one line, with what
// to do. Vite+ 1.10 and later trace it, so there is nothing to say. The project's Vite+ is stood
// in for by its package.json: only its version is read.
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test, { after } from "node:test"
import { aliasTasks, nestedTaskReason, planWhy } from "./vite-plus.ts"

const temporaryDirectories: string[] = []
after(() => {
  for (const directory of temporaryDirectories) rmSync(directory, { recursive: true, force: true })
})

const project = (version: string) => {
  const root = mkdtempSync(join(tmpdir(), "effect-ci-vite-plus-nested-"))
  temporaryDirectories.push(root)
  mkdirSync(join(root, "node_modules/vite-plus"), { recursive: true })
  writeFileSync(join(root, "node_modules/vite-plus/package.json"), JSON.stringify({ name: "vite-plus", version }))
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "app", private: true, scripts: {
    mixed: "tsc --noEmit && vpr lint:source",
    both: "vpr lint:source && vp run test:source",
  } }))
  return root
}

test("Vite+ 1.9 and earlier: a mixed script says why it isn't cached, and what to call instead", () => {
  for (const version of ["1.8.0", "1.9.0"])
    assert.equal(nestedTaskReason(project(version), "pnpm mixed"),
      `its script starts a cached Vite+ task inside another command, which Vite+ ${version} can't trace (1.10 can); call the task directly, as \`vpr lint:source\``)
})

test("Vite+ 1.10 and later: a mixed script is traced, so there is no reason", () => {
  for (const version of ["1.10.0", "1.11.1", "2.0.0"]) assert.equal(nestedTaskReason(project(version), "pnpm mixed"), undefined)
})

test("a script that only starts tasks runs as those tasks on any Vite+", () => {
  for (const version of ["1.8.0", "1.11.1"]) {
    const root = project(version)
    assert.deepEqual(aliasTasks(root, "both"), ["lint:source", "test:source"])
    assert.equal(aliasTasks(root, "mixed"), undefined)
  }
})

test("why a task runs again is the change Vite+ found, in this checkout's paths", () => {
  const plan = (cache: object) => JSON.stringify({ version: 1, workspaceRoot: "/repo/app", plan: { build: { steps: [{ cache: { status: "hit" } }, { cache }] } } })
  const file = { kind: "file", path: "src/App.css", change: "changed" }
  assert.deepEqual(planWhy(plan({ status: "changed", changes: [file] }), "/repo"), { reason: "inputs-changed", files: ["app/src/App.css"], fileCount: 1 })
  assert.deepEqual(planWhy(plan({ status: "changed", changes: [file], changesPartial: true }), "/repo"), { reason: "inputs-changed", files: ["app/src/App.css"] })
  assert.deepEqual(planWhy(plan({ status: "changed", changes: [{ kind: "env", name: "MODE", change: "changed" }] }), "/repo"), { reason: "setting-changed", name: "MODE" })
  assert.equal(planWhy(plan({ status: "noBaseline" }), "/repo"), undefined)
})
