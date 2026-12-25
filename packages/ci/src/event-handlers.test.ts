import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import * as Schema from "effect/Schema"
import { eventFromName } from "./event.ts"
import * as CI from "./index.ts"
import { landingOf } from "./landing.ts"

const event = (name: string, ref?: string) => eventFromName(name, { provider: "local", ...(ref ? { ref } : {}) })
const ran = async (workflow: CI.Workflow<void>, on: CI.Event, options: CI.RunOptions = {}) =>
  (await CI.runPromise(workflow, { output: "silent", event: on, ...options })).plan.nodes.map(({ id, status }) => `${id}: ${status}`)

const check = CI.step("check", function* () {})
const deploy = CI.step("deploy", function* () {})
const onMain = CI.Condition.ref("refs/heads/main")

test("several events share a handler, and a table takes a step, a condition or a function", async () => {
  const shared = CI.on(["Push", "MergeQueue"], check)
  assert.deepEqual(await ran(shared, event("push")), ["check: complete"])
  assert.deepEqual(await ran(shared, event("merge_group")), ["check: complete"])
  assert.deepEqual(await ran(shared, event("pull_request")), [])

  const table = CI.on({ Push: deploy.pipe(CI.when(onMain)), PullRequest: CI.on({ PullRequest: check }), Schedule: () => check })
  assert.deepEqual(await ran(table, event("push", "refs/heads/main")), ["deploy: complete"])
  assert.deepEqual(await ran(table, event("push", "refs/heads/feature")), ["deploy: skipped"])
  assert.deepEqual(await ran(table, event("pull_request")), ["check: complete"])
  assert.deepEqual(await ran(table, event("schedule")), ["check: complete"])
})

test("readJson decodes a file or names what is wrong with it, and a plan gets its own value", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "read-json-"))
  try {
    const seen: Array<string> = []
    const read = CI.on(["Push"], CI.step("read", function* () {
      const { version } = yield* CI.Workspace.local(cwd).readJson("release.json", Schema.Struct({ version: Schema.String }))
        .pipe(CI.whenPlanning(() => ({ version: "planned" })))
      seen.push(version)
    }))
    await ran(read, event("push"), { mode: "plan" })
    await assert.rejects(ran(read, event("push")), /release\.json doesn't exist/)
    writeFileSync(join(cwd, "release.json"), `{ "version": 2 }`)
    await assert.rejects(ran(read, event("push")), /release\.json: Expected string.*version/s)
    writeFileSync(join(cwd, "release.json"), `{ "version": "2.0.0" }`)
    await ran(read, event("push"))
    assert.deepEqual(seen, ["planned", "2.0.0"])
  } finally { rmSync(cwd, { recursive: true, force: true }) }
})

test("CI.landFirst and CI.mergeQueue say how main lands, the last one counts, and a workflow keeps its events", async () => {
  const checks = CI.on({ Push: check, MainFailed: ({ commit, inARow }) => CI.step(`fix ${commit} ${inARow}`, function* () {}) })
  assert.equal(landingOf(checks), "queue")
  assert.equal(landingOf(checks.pipe(CI.provide(CI.landFirst))), "first")
  assert.equal(landingOf(checks.pipe(CI.provide(CI.landFirst), CI.provide(CI.notifier("n", () => {})))), "first")
  assert.equal(landingOf(checks.pipe(CI.provide(CI.landFirst), CI.provide(CI.mergeQueue))), "queue")
  const failed = eventFromName("main_failed", { provider: "cloudflare", payload: { commit: "abc", run: "run-1", inARow: 2, failed: [{ check: "test", error: "broke" }] } })
  assert.deepEqual(await ran(checks.pipe(CI.provide(CI.landFirst)), failed), ["fix abc 2: complete"])
})
