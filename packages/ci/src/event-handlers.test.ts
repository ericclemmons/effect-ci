import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { eventFromName } from "./event.ts"
import * as CI from "./index.ts"
import { protectedOf, queueOf, queuesOf } from "./merge-queue.ts"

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

test("CI.mergeQueue: none by default, one for each branch it names, the last one counts, and a workflow keeps its events", async () => {
  const checks = CI.on({ Push: check, MergeQueue: ({ base }) => base === "main" ? CI.all([check, deploy]) : check }), of = (workflow: CI.Workflow<void>, branch: string) => queueOf(queuesOf(workflow), branch, "main")
  assert.equal(of(checks, "main"), undefined)
  const both = checks.pipe(CI.provide(CI.mergeQueue(), CI.mergeQueue({ branches: ["staging"], concurrency: 1 })), CI.provide(CI.notifier("n", () => {})))
  assert.deepEqual([of(both, "main"), of(both, "staging"), of(both, "feature")], [{}, { branches: ["staging"], concurrency: 1 }, undefined])
  assert.deepEqual(of(both.pipe(CI.provide(CI.mergeQueue({ afterFailure: "stop" }))), "main"), { afterFailure: "stop" })
  assert.deepEqual(await ran(both, eventFromName("merge_group", { provider: "cloudflare", payload: { merge_group: { base_ref: "refs/heads/staging" } } })), ["check: complete"])
  assert.throws(() => CI.on(["Push"], check).pipe(CI.provide(CI.mergeQueue())), /no MergeQueue handler/)
  for (const wrong of [{ concurrency: 0 }, { branches: [] }, { branches: ["-x"] }]) assert.throws(() => CI.mergeQueue(wrong), /CI\.mergeQueue: /)
})

test("CI.protect: the branches it names and those with a queue, and it needs no MergeQueue handler", () => {
  const pushes = CI.on(["Push"], check).pipe(CI.provide(CI.protect({ branches: ["staging"] })))
  assert.deepEqual([queuesOf(pushes), protectedOf(pushes)], [[], ["staging"]])
  assert.deepEqual(protectedOf(CI.on(["MergeQueue"], check).pipe(CI.provide(CI.mergeQueue({ branches: ["main", "next"] }), CI.protect({ branches: ["next", "staging"] })))), ["main", "next", "staging"])
  for (const branches of [[], ["-x"]]) assert.throws(() => CI.protect({ branches }), /CI\.protect: /)
})

test("a failed check pipes to an agent: it reads what failed, and nothing after it runs", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "to-agent-")), command = (id: string, text: string) => CI.step(id, function* () { yield* CI.Workspace.local(cwd).exec(text) })
  try {
    const red = command("test", "echo 'Error: expected 2'; exit 1")
    const askAgent = CI.step("ask agent", function* () { yield* CI.env("EFFECT_CI_FAILURE"); yield* CI.Workspace.local(cwd).exec(`printf %s "$EFFECT_CI_FAILURE" > asked.json`) })
    const workflow = CI.on({ Push: function* () { yield* CI.all([red, check]).pipe(Effect.tapError(() => askAgent)); yield* deploy } })
    await assert.rejects(ran(workflow, event("push")))
    const { checks } = JSON.parse(readFileSync(join(cwd, "asked.json"), "utf8"))
    assert.deepEqual(checks.map(({ check, error }: { check: string; error: string }) => [check, error]), [["test", "Error: expected 2"]])
    const { plan } = await CI.runPromise(workflow, { output: "silent", event: event("push"), mode: "plan" })
    assert.ok(!plan.nodes.some(({ id }) => id === "ask agent"), "a run without a failure never asks")
  } finally { rmSync(cwd, { recursive: true, force: true }) }
})
