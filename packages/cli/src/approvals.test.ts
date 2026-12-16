import assert from "node:assert/strict"
import { existsSync, rmSync } from "node:fs"
import test from "node:test"
import * as CI from "@effect-ci/ci"
import * as CIInternal from "@effect-ci/ci/internal"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import { approvalEnvironmentName, approvalRequestMarker, environmentApprovalHandler, environmentDecision } from "./approvals.ts"

const request = { stepId: "approve PR", title: "Approve?", summary: "Build passed", requestId: "w:approve PR", workflowId: "w" }

test("a step's own variable answers only that step; EFFECT_CI_APPROVAL answers all", () => {
  assert.equal(approvalEnvironmentName("approve PR"), "EFFECT_CI_APPROVAL_APPROVE_PR")
  assert.equal(approvalEnvironmentName("deploy"), "EFFECT_CI_APPROVAL_DEPLOY")
  assert.equal(environmentDecision({ EFFECT_CI_APPROVAL_DEPLOY: "true" }, "deploy"), "approved")
  assert.equal(environmentDecision({ EFFECT_CI_APPROVAL_DEPLOY: "true" }, "release"), undefined)
  assert.equal(environmentDecision({ EFFECT_CI_APPROVAL_DEPLOY: "false", EFFECT_CI_APPROVAL: "approved" }, "deploy"), "rejected")
  assert.equal(environmentDecision({ EFFECT_CI_APPROVAL: "approved" }, "release"), "approved")
  assert.equal(environmentDecision({ EFFECT_CI_APPROVAL_DEPLOY: "yes please" }, "deploy"), undefined)
})

test("without a decision the request fails unavailable, and a hosted run reports it", async () => {
  const writes: string[] = []
  const write = process.stderr.write
  process.stderr.write = ((chunk: string) => (writes.push(String(chunk)), true)) as typeof process.stderr.write
  try {
    const exit = await Effect.runPromiseExit(environmentApprovalHandler({ EFFECT_CI_HOSTED_APPROVALS: "1" }).request(request))
    assert.ok(Exit.isFailure(exit))
    const plain = await Effect.runPromiseExit(environmentApprovalHandler({}).request(request))
    assert.ok(Exit.isFailure(plain))
  } finally { process.stderr.write = write }
  assert.equal(writes.length, 1)
  assert.ok(writes[0]!.startsWith(approvalRequestMarker))
  assert.deepEqual(JSON.parse(writes[0]!.slice(approvalRequestMarker.length)), { stepId: "approve PR", title: "Approve?", summary: "Build passed" })
  const approved = await Effect.runPromise(environmentApprovalHandler({ EFFECT_CI_APPROVAL_APPROVE_PR: "true" }).request(request))
  assert.deepEqual(approved, { decision: "approved" })
  assert.ok(CIInternal.approvalRequestMarker === approvalRequestMarker)
})

test("a local terminal answers one request at a time; environment decisions and hosted runs never ask", async () => {
  const asked: string[] = []
  const answers = new Map<string, () => void>()
  const prompt = (approval: { readonly title: string }) => {
    asked.push(approval.title)
    return new Promise<CI.ApprovalDecision>(resolve => answers.set(approval.title, () => resolve(approval.title === "Ship?" ? "approved" : "rejected")))
  }
  const handler = environmentApprovalHandler({}, prompt)
  const both = Promise.all([
    Effect.runPromiseExit(handler.request({ ...request, stepId: "deploy", title: "Ship?" })),
    Effect.runPromiseExit(handler.request({ ...request, stepId: "migrate", title: "Migrate?" })),
  ])
  while (asked.length === 0) await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(asked, ["Ship?"])
  answers.get("Ship?")!()
  while (asked.length === 1) await new Promise(resolve => setImmediate(resolve))
  answers.get("Migrate?")!()
  const [deploy, migrate] = await both
  assert.deepEqual(deploy, Exit.succeed({ decision: "approved" }))
  assert.deepEqual(migrate, Exit.succeed({ decision: "rejected" }))

  assert.deepEqual(await Effect.runPromise(environmentApprovalHandler({ EFFECT_CI_APPROVAL: "true" }, prompt).request(request)), { decision: "approved" })
  const write = process.stderr.write
  process.stderr.write = (() => true) as typeof process.stderr.write
  try {
    assert.ok(Exit.isFailure(await Effect.runPromiseExit(environmentApprovalHandler({ EFFECT_CI_HOSTED_APPROVALS: "1" }, prompt).request(request))))
  } finally { process.stderr.write = write }
  assert.deepEqual(asked, ["Ship?", "Migrate?"])
})

test("an approval with a command hands it to the approver: it runs without CI.env secrets and its exit decides", async () => {
  const marker = `${process.env.TMPDIR ?? "/tmp"}/effect-ci-approval-${process.pid}`
  const command = `test -z "$NPM_TOKEN" && test -z "$EFFECT_CI_ENV" && touch ${marker}`
  const npm = { ...request, stepId: "approve", command }
  const prompt = async () => "approved" as const

  const approved = await Effect.runPromise(environmentApprovalHandler({ NPM_TOKEN: "secret", EFFECT_CI_ENV: "NPM_TOKEN" }, prompt).request(npm))
  assert.deepEqual(approved, { decision: "approved" })
  assert.ok(existsSync(marker))
  rmSync(marker)

  const failed = await Effect.runPromiseExit(environmentApprovalHandler({}, prompt).request({ ...npm, command: "exit 3" }))
  assert.ok(Exit.isFailure(failed))
  assert.match(String(Exit.isFailure(failed) && failed.cause), /exit 3 exited 3/)

  // No terminal and no decision: the approver gets the command instead of a container or agent running it.
  for (const environment of [{}, { EFFECT_CI_HOSTED_APPROVALS: "1", EFFECT_CI_APPROVAL: "true" }]) {
    const unavailable = await Effect.runPromiseExit(environmentApprovalHandler(environment).request(npm))
    assert.ok(Exit.isFailure(unavailable))
    assert.match(String(unavailable.cause), /Approve: test -z/)
  }
})
