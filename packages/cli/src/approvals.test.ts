import assert from "node:assert/strict"
import test from "node:test"
import * as CI from "@effect-ci/ci"
import * as CIInternal from "@effect-ci/ci/internal"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import { approvalEnvironmentName, approvalRequestMarker, environmentApprovalHandler, environmentDecision, pendingApprovalOf } from "./approvals.ts"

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

test("a pending approval is read only from the host's request step", () => {
  const approval = { requestId: "hosted-ci:project workflow:deploy", stepId: "project workflow", title: "Approve?", summary: "s",
    path: "runs/abc-1/approvals/hosted-ci%3Aproject%20workflow%3Adeploy" }
  assert.deepEqual(pendingApprovalOf({ type: "step_completed", stepName: "approval:request:project workflow:deploy", output: JSON.stringify({ approval }) }), approval)
  assert.equal(pendingApprovalOf({ type: "step_completed", stepName: "command", output: { approval } }), undefined)
  assert.equal(pendingApprovalOf({ type: "step_completed", stepName: "approval:request:x", output: { approval: { ...approval, path: "https://elsewhere/x" } } }), undefined)
})
