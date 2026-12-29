import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test, { after } from "node:test"
import * as Effect from "effect/Effect"
import * as CI from "./index.ts"
import { ApprovalReplay, formatPlan } from "./internal.ts"

// Every temporary directory goes, even when a test fails.
const temporaryDirectories: string[] = []
const temporaryDirectory = (prefix: string) => {
  const directory = mkdtempSync(prefix)
  temporaryDirectories.push(directory)
  return directory
}
after(() => {
  for (const directory of temporaryDirectories) rmSync(directory, { recursive: true, force: true })
})

const directory = temporaryDirectory(join(tmpdir(), "approval-split-"))
const source = { checkout: Effect.sync(() => CI.Workspace.local(directory)) }

test("an approval that came before says so on its own line", async () => {
  const build = CI.step("build", function* () { return yield* (yield* (yield* CI.Source).checkout()).exec("echo built") })
  const deploy = CI.step("deploy", function* () {
    const workspace = yield* build
    yield* CI.approval({ title: "Ship it?" })
    yield* workspace.exec("echo deployed")
  })
  const workflow = CI.workflow("split", function* () { yield* deploy })
  const { plan } = await CI.runPromise(CI.workflow("split", workflow.effect.pipe(
    Effect.provideService(ApprovalReplay, { decide: () => Effect.succeed("replay" as const), approved: () => Effect.void }))), { output: "silent", source })
  assert.match(formatPlan(plan), /✓ Ship it\? ⚡ previously approved depends on build\n✓ deploy if approved/)
})

test("an approval in a workflow body gates what the workflow yields after it", async () => {
  const build = CI.step("build", function* () {
    const checkout = yield* CI.Source
    const workspace = yield* checkout.checkout()

    return yield* workspace.exec("echo built")
  })
  const announce = CI.step("announce", function* () {
    const workspace = yield* build

    yield* workspace.exec("echo announced")
  })
  const workflow = CI.workflow("body", function* () {
    yield* build
    yield* CI.approval({ title: "Announce?", summary: "Built." })
    yield* announce
  })

  const asked: Array<string> = []
  await CI.runPromise(CI.workflow("twice", function* () {
    yield* CI.approval({ title: "Continue?", summary: "First." })
    yield* CI.approval({ title: "Continue?", summary: "Second." })
  }), { output: "silent", source, approval: { request: (request) => Effect.sync(() => {
    asked.push(request.requestId)
    return { decision: "approved" as const }
  }) } })
  assert.deepEqual(asked, ["twice:1", "twice:2"])

  const { plan } = await CI.runPromise(workflow, { output: "silent", source, mode: "plan" })

  assert.match(formatPlan(plan), /○ build\n  \$ echo built\n.*\n⏸ Announce\? after build\n○ announce depends on build if approved/)
  await assert.rejects(CI.runPromise(workflow, { output: "silent", source, approval: {
    request: () => Effect.succeed({ decision: "rejected" as const }),
  } }), /body approval was rejected/)
})

test("a no is a failure the workflow can go on from", async () => {
  const seen: Array<string> = []
  const release = CI.step("release", function* () {
    yield* CI.approval({ title: "Ship?" })
    seen.push("released")
  })
  const program = CI.workflow("caught", function* () {
    yield* release.pipe(Effect.catch(() => Effect.sync(() => { seen.push("notified") })))
  })
  await Effect.runPromise(CI.run(program, { output: "silent", approval: { request: () => Effect.succeed({ decision: "rejected" as const }) } }))
  assert.deepEqual(seen, ["notified"])
})
