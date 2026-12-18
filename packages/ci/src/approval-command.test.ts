import assert from "node:assert/strict"
import test from "node:test"
import * as Effect from "effect/Effect"
import * as CI from "./index.ts"

const approve = CI.step("approve", function* () {
  const approval = yield* CI.Approval

  yield* approval.request({ title: "Publish?", summary: "Staged.", command: ["npm", "stage", "approve", "id"] })
})

test("a host that can't run approval commands fails the request instead of approving without it", async () => {
  const asked: Array<string> = []
  const host: CI.ApprovalHandler = { request: (request) => Effect.sync(() => (asked.push(request.stepId), { decision: "approved" as const })) }

  await assert.rejects(CI.runPromise(CI.workflow("publish", function* () {
    yield* approve
  }), { output: "silent", approval: host }), /Approve: npm stage approve id/)
  assert.deepEqual(asked, [])

  await CI.runPromise(CI.workflow("publish", function* () {
    yield* approve
  }), { output: "silent", approval: { ...host, runsCommands: true } })
  assert.deepEqual(asked, ["approve"])
})
