import assert from "node:assert/strict"
import test from "node:test"
import * as Effect from "effect/Effect"
import * as CI from "./index.ts"
import { writesNothing } from "./input-evidence-match.ts"
import { ApprovalReplay, type ApprovalReplayInput } from "./internal.ts"

const traced = (task: string) => ({ trace: { tool: "vite-plus" as const, task } })

/** Runs `workflow` against a check cache that holds a pass for every request, and says
 * which steps asked it and which commands still ran. */
const run = async (workflow: CI.Workflow<unknown>, cache: { readonly reusesSteps?: true } = { reusesSteps: true }) => {
  const asked: Array<string> = []
  const ran: Array<string> = []
  const result = await CI.runPromise(workflow, {
    output: "silent",
    executor: { execute: ({ command }) => Effect.sync(() => { ran.push(command); return { exitCode: 0, stdout: "", stderr: "" } }) },
    checkCache: {
      ...cache,
      lookup: request => Effect.sync(() => { asked.push(request.stepId); return true }),
      record: () => Effect.void,
    },
  })
  return { asked: asked.sort(), ran: ran.sort(), result }
}

test("every step is reused by default, with no marker", async () => {
  const lint = CI.step("lint", function* () {
    yield* CI.Workspace.local("/fixture").exec("vp run lint", traced("lint"))
  })
  const build = CI.step("build", function* () {
    return yield* CI.Workspace.local("/fixture").exec("vp run build", traced("build"))
  })
  // A deploy is a step like any other: reused while its inputs are unchanged.
  const deploy = CI.step("deploy", function* () {
    yield* (yield* build).exec("vp run deploy", traced("deploy"))
  })
  const { asked, ran, result } = await run(CI.workflow("reuse", function* () {
    yield* lint
    yield* deploy
  }))
  assert.deepEqual(asked, ["build", "deploy", "lint"])
  assert.deepEqual(ran, [])
  assert.deepEqual(result.plan.nodes.map(node => [node.id, node.status]).sort(),
    [["build", "verified"], ["deploy", "verified"], ["lint", "verified"]])
})

test("CI.always is the only opt-out: it never asks and always runs", async () => {
  const smoke = CI.step("smoke", function* () {
    yield* CI.Workspace.local("/fixture").exec("vp run smoke", traced("smoke"))
  }).pipe(CI.always)
  const { asked, ran, result } = await run(CI.workflow("always", () => smoke))
  assert.deepEqual(asked, [])
  assert.deepEqual(ran, ["vp run smoke"])
  assert.equal(result.plan.nodes.find(node => node.id === "smoke")?.status, "complete")
})

test("CI.check is a deprecated alias: the same reuse, and still the only thing a legacy check cache is asked about", async () => {
  const plain = CI.step<void>("plain", function* () {
    yield* CI.Workspace.local("/fixture").exec("vp run plain", traced("plain"))
  })
  const checked = CI.step("checked", function* () {
    yield* CI.Workspace.local("/fixture").exec("vp run checked", traced("checked"))
  }).pipe(CI.check)
  const workflow = CI.workflow("alias", () => CI.all([plain, checked]))
  assert.deepEqual((await run(workflow)).asked, ["checked", "plain"])
  const legacy = await run(workflow, {})
  assert.deepEqual(legacy.asked, ["checked"])
  assert.deepEqual(legacy.ran, ["vp run plain"])
})

test("an untraced command is never skipped on a receipt", async () => {
  const stamp = CI.step("stamp", function* () {
    yield* CI.Workspace.local("/fixture").exec("node scripts/stamp.ts", { trace: false })
  })
  const { asked, ran } = await run(CI.workflow("untraced", () => stamp))
  assert.deepEqual(asked, [])
  assert.deepEqual(ran, ["node scripts/stamp.ts"])
})

test("a receipt skips only a pass that wrote nothing; one that wrote files is restored by Vite+", () => {
  const base = { root: ".", inputs: {}, env: {} }
  assert.equal(writesNothing({ ...base, writes: [] }), true)
  assert.equal(writesNothing({ ...base, writes: ["dist/index.js"] }), false)
  // A receipt from before writes were recorded: unknown, so not skipped.
  assert.equal(writesNothing(base), false)
})

test("an approved step with the same inputs reuses its pass and its approval", async () => {
  // A replay store with the host's rule: an earlier approval of the same request replays
  // when everything before it was reused or verified.
  const approved = new Set<string>()
  const keyOf = (input: ApprovalReplayInput) => `${input.approval.id}@${input.approval.key}`
  const replay = {
    decide: (input: ApprovalReplayInput) => Effect.succeed(!input.force &&
      input.upstream.every(({ status }) => status === "reused" || status === "verified") && approved.has(keyOf(input)) ? "replay" as const : "ask" as const),
    approved: (input: ApprovalReplayInput) => Effect.sync(() => { approved.add(keyOf(input)) }),
  }
  const review = CI.step("review", function* () {
    const workspace = CI.Workspace.local("/fixture")
    yield* workspace.exec("vp run test", traced("test"))
    yield* CI.approval({ title: "Looks right?", summary: "Tests passed." })
    yield* workspace.exec("vp run e2e", traced("e2e"))
  })
  const attempt = async (passes: boolean) => {
    const asked: Array<string> = [], ran: Array<string> = [], looked: Array<string> = []
    const workflow = CI.workflow("approved", () => review)
    const result = await CI.runPromise(CI.workflow(workflow.id, workflow.effect.pipe(Effect.provideService(ApprovalReplay, replay))), {
      output: "silent",
      approval: { request: request => Effect.sync(() => { asked.push(request.requestId); return { decision: "approved" as const, actor: "eric" } }) },
      executor: { execute: ({ command }) => Effect.sync(() => { ran.push(command); return { exitCode: 0, stdout: "", stderr: "" } }) },
      checkCache: {
        reusesSteps: true,
        lookup: request => Effect.sync(() => { looked.push(request.command); return passes }),
        record: () => Effect.void,
      },
    })
    const node = result.plan.nodes.find(node => node.id === "review")
    return { asked, ran, looked, status: node?.status, approval: node?.approvals?.[0]?.status }
  }
  const first = await attempt(false)
  assert.deepEqual(first, { asked: ["approved:review:1"], ran: ["vp run test", "vp run e2e"], looked: ["vp run test", "vp run e2e"],
    status: "complete", approval: "approved" })
  // Same inputs: both commands are verified by their receipts, and the approval replays without asking.
  const second = await attempt(true)
  assert.deepEqual(second, { asked: [], ran: [], looked: ["vp run test", "vp run e2e"], status: "verified", approval: "reused" })
})
