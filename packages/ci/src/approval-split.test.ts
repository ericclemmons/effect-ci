import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test, { after } from "node:test"
import * as Effect from "effect/Effect"
import * as CI from "./index.ts"
import { ApprovalReplay, formatPlan, type ApprovalReplayInput } from "./internal.ts"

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

const pipeline = (summary = "Preview is up.") => {
  const build = CI.step("build", function* () {
    const checkout = yield* CI.Source
    const workspace = yield* checkout.checkout()

    return yield* workspace.exec("echo built")
  })
  const deploy = CI.step("deploy", function* () {
    const workspace = yield* build

    yield* CI.approval({ title: "Ship it?", summary })
    yield* workspace.exec("echo deployed")
  })
  return CI.workflow("split", function* () {
    yield* deploy
  })
}

/**
 * A replay store with the agreed rule: replay only an earlier approval of the
 * same request, when every node before it replayed and the run isn't forced.
 * `build` replays from a step-result cache unless `replayBuild` is false.
 */
const memory = () => {
  const approvals = new Set<string>()
  const recorded: Array<string> = []
  const asked: Array<string> = []
  const keyOf = (input: ApprovalReplayInput) => `${input.approval.id}@${input.approval.key}`
  const replay = {
    decide: (input: ApprovalReplayInput) => Effect.succeed(
      !input.force && input.upstream.every(({ status }) => status === "reused") && approvals.has(keyOf(input)) ? "replay" as const : "ask" as const),
    approved: (input: ApprovalReplayInput) => Effect.sync(() => {
      recorded.push(input.approval.id)
      approvals.add(keyOf(input))
    }),
  }
  return {
    asked,
    recorded,
    run: (workflow: CI.Workflow<unknown>, decision: CI.ApprovalDecision, extra: { readonly force?: boolean; readonly replayBuild?: boolean } = {}) =>
      CI.runPromise(CI.workflow(workflow.id, workflow.effect.pipe(Effect.provideService(ApprovalReplay, replay))), {
        output: "silent",
        source,
        approval: { request: (request) => Effect.sync(() => {
          asked.push(request.requestId)
          return { decision, actor: "eric" }
        }) },
        stepResultCache: {
          lookup: ({ stepId }) => Effect.succeed(stepId === "build" && extra.replayBuild !== false ? { value: CI.Workspace.local(directory) } : undefined),
          record: () => Effect.void,
        },
        ...(extra.force ? { force: true } : {}),
      }),
  }
}

test("an unchanged rerun replays the approval when everything before it replayed", async () => {
  const state = memory()

  const first = await state.run(pipeline(), "approved")
  const second = await state.run(pipeline(), "approved")

  assert.deepEqual(state.asked, ["split:deploy:1"])
  assert.deepEqual(state.recorded, ["split:deploy:1"])
  assert.equal(first.plan.nodes.find((node) => node.id === "deploy")?.approvals?.[0]?.status, "approved")
  assert.equal(second.plan.nodes.find((node) => node.id === "deploy")?.approvals?.[0]?.status, "reused")
  assert.match(formatPlan(second.plan), /✓ Ship it\? ⚡ previously approved depends on build\n✓ deploy if approved/)
})

test("a changed request, a forced run, or upstream work asks again", async () => {
  const state = memory()
  await state.run(pipeline(), "approved")

  await state.run(pipeline("Preview has a new build."), "approved")
  await state.run(pipeline(), "approved", { force: true })
  await state.run(pipeline(), "approved", { replayBuild: false })

  assert.equal(state.asked.length, 4)
})

test("a refusal is never remembered, and an unchanged retry asks again under the same id", async () => {
  const state = memory()

  await assert.rejects(state.run(pipeline(), "rejected"), /deploy was rejected by eric/)
  await state.run(pipeline(), "approved")

  assert.deepEqual(state.asked, ["split:deploy:1", "split:deploy:1"])
  assert.deepEqual(state.recorded, ["split:deploy:1"])
})

test("the step that asked is never replayed whole, and repeats of one question get their own ids", async () => {
  const recorded: Array<string> = []
  const asked: Array<string> = []
  const twice = CI.step("twice", function* () {
    const checkout = yield* CI.Source
    const workspace = yield* checkout.checkout()

    yield* workspace.exec("echo first")
    yield* CI.approval({ title: "Continue?", summary: "First half done." })
    yield* workspace.exec("echo second")
    yield* CI.approval({ title: "Continue?", summary: "Second half done." })
  })

  const result = await CI.runPromise(CI.workflow("repeat", function* () {
    yield* twice
  }), {
    output: "silent",
    source,
    approval: { request: (request) => Effect.sync(() => {
      asked.push(request.requestId)
      return { decision: "approved" as const }
    }) },
    stepResultCache: {
      lookup: () => Effect.undefined,
      record: ({ stepId }) => Effect.sync(() => { recorded.push(stepId) }),
    },
  })

  assert.deepEqual(asked, ["repeat:twice:1", "repeat:twice:2"])
  assert.deepEqual(recorded, [])
  assert.deepEqual(result.plan.nodes[0]?.approvals?.map((approval) => approval.after), [1, 2])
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
