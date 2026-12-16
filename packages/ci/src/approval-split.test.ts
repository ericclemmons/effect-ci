import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import * as Effect from "effect/Effect"
import * as CI from "./index.ts"
import { formatPlan } from "./internal.ts"

const directory = mkdtempSync(join(tmpdir(), "approval-split-"))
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

/** Remembers approvals in memory, and lets `build` replay from a step-result cache. */
const memory = () => {
  const approvals = new Map<string, CI.ApprovalResult>()
  const recorded: Array<string> = []
  const asked: Array<string> = []
  const keyOf = (request: CI.ApprovalReplayRequest) => `${request.requestId}@${request.digest}`
  return {
    asked,
    recorded,
    options: (decision: CI.ApprovalDecision, extra: { readonly force?: boolean; readonly replayBuild?: boolean } = {}): CI.RunOptions => ({
      output: "silent",
      source,
      approval: { request: (request) => Effect.sync(() => {
        asked.push(request.requestId)
        return { decision, actor: "eric" }
      }) },
      approvalReplay: {
        lookup: (request) => Effect.sync(() => approvals.get(keyOf(request))),
        record: (request, result) => Effect.sync(() => {
          recorded.push(request.requestId)
          approvals.set(keyOf(request), result)
        }),
      },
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

  const first = await CI.runPromise(pipeline(), state.options("approved"))
  const second = await CI.runPromise(pipeline(), state.options("approved"))

  assert.deepEqual(state.asked, ["split:deploy:Ship it?"])
  assert.deepEqual(state.recorded, ["split:deploy:Ship it?"])
  assert.equal(first.plan.nodes.find((node) => node.id === "deploy")?.approvals?.[0]?.status, "approved")
  assert.equal(second.plan.nodes.find((node) => node.id === "deploy")?.approvals?.[0]?.status, "reused")
  assert.match(formatPlan(second.plan), /✓ Ship it\? ⚡ previously approved depends on build\n✓ deploy if approved/)
})

test("a changed request, a forced run, or upstream work asks again", async () => {
  const state = memory()
  await CI.runPromise(pipeline(), state.options("approved"))

  await CI.runPromise(pipeline("Preview has a new build."), state.options("approved"))
  await CI.runPromise(pipeline(), state.options("approved", { force: true }))
  await CI.runPromise(pipeline(), state.options("approved", { replayBuild: false }))

  assert.equal(state.asked.length, 4)
})

test("a refusal is never remembered, and an unchanged retry asks again under the same id", async () => {
  const state = memory()

  await assert.rejects(CI.runPromise(pipeline(), state.options("rejected")), /deploy was rejected by eric/)
  await CI.runPromise(pipeline(), state.options("approved"))

  assert.deepEqual(state.asked, ["split:deploy:Ship it?", "split:deploy:Ship it?"])
  assert.deepEqual(state.recorded, ["split:deploy:Ship it?"])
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

  assert.deepEqual(asked, ["repeat:twice:Continue?", "repeat:twice:Continue?#2"])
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

  const { plan } = await CI.runPromise(workflow, { output: "silent", source, mode: "plan" })

  assert.match(formatPlan(plan), /○ build\n  \$ echo built\n.*\n⏸ Announce\? after build\n○ announce depends on build if approved/)
  await assert.rejects(CI.runPromise(workflow, { output: "silent", source, approval: {
    request: () => Effect.succeed({ decision: "rejected" as const }),
  } }), /body approval was rejected/)
})
