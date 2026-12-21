import assert from "node:assert/strict"
import { existsSync, rmSync } from "node:fs"
import test from "node:test"
import * as CI from "@effect-ci/ci"
import * as CIInternal from "@effect-ci/ci/internal"
import * as Effect from "effect/Effect"
import * as Cause from "effect/Cause"
import * as Exit from "effect/Exit"
import { approvalEnvironmentName, approvalEnvironmentNames, approvalId, approvalRequestMarker, environmentApprovalHandler, environmentDecision } from "./approvals.ts"

const request = { stepId: "approve PR", title: "Approve?", summary: "Build passed", requestId: "w:approve PR", workflowId: "w", key: "0123456789abcdef" }

test("a step's own variable answers only that step; EFFECT_CI_APPROVAL answers all", () => {
  assert.equal(approvalEnvironmentName("approve PR"), "EFFECT_CI_APPROVAL_APPROVE_PR")
  assert.equal(approvalEnvironmentName("deploy"), "EFFECT_CI_APPROVAL_DEPLOY")
  assert.equal(environmentDecision({ EFFECT_CI_APPROVAL_DEPLOY: "true" }, "deploy"), "approved")
  assert.equal(environmentDecision({ EFFECT_CI_APPROVAL_DEPLOY: "true" }, "release"), undefined)
  assert.equal(environmentDecision({ EFFECT_CI_APPROVAL_DEPLOY: "false", EFFECT_CI_APPROVAL: "approved" }, "deploy"), "rejected")
  assert.equal(environmentDecision({ EFFECT_CI_APPROVAL: "approved" }, "release"), "approved")
  assert.equal(environmentDecision({ EFFECT_CI_APPROVAL_DEPLOY: "yes please" }, "deploy"), undefined)
})

test("an approval's id is its title, so the agent hint names it; the step's variable still answers", () => {
  const ship = { stepId: "deploy", title: "Ship it?" }
  assert.equal(approvalId(ship), "SHIP_IT")
  assert.deepEqual(approvalEnvironmentNames(ship), ["EFFECT_CI_APPROVAL_SHIP_IT", "EFFECT_CI_APPROVAL_DEPLOY"])
  // A title without letters or digits falls back to the step.
  assert.equal(approvalId({ stepId: "release notes", title: "???" }), "RELEASE_NOTES")
  assert.deepEqual(approvalEnvironmentNames({ stepId: "ship it", title: "Ship it!" }), ["EFFECT_CI_APPROVAL_SHIP_IT"])
  // Its own variable wins over its step's, which a host that remembers decisions by step still sets.
  assert.equal(environmentDecision({ EFFECT_CI_APPROVAL_SHIP_IT: "true" }, ship), "approved")
  assert.equal(environmentDecision({ EFFECT_CI_APPROVAL_DEPLOY: "true" }, ship), "approved")
  assert.equal(environmentDecision({ EFFECT_CI_APPROVAL_SHIP_IT: "false", EFFECT_CI_APPROVAL_DEPLOY: "true" }, ship), "rejected")
  assert.equal(environmentDecision({ EFFECT_CI_APPROVAL_SHIP_IT: "true" }, { stepId: "deploy", title: "Migrate?" }), undefined)
  assert.equal(environmentDecision({ EFFECT_CI_APPROVAL: "approved" }, ship), "approved")
})

test("without a decision the request fails unavailable, and a hosted run reports it", async () => {
  const writes: string[] = []
  const write = process.stderr.write
  process.stderr.write = ((chunk: string) => (writes.push(String(chunk)), true)) as typeof process.stderr.write
  try {
    const exit = await Effect.runPromiseExit(environmentApprovalHandler({ EFFECT_CI_HOSTED_APPROVALS: "1" }).request(request))
    assert.ok(Exit.isFailure(exit))
    const plain = await Effect.runPromiseExit(environmentApprovalHandler({}, undefined, "ci run deploy").request(request))
    assert.ok(Exit.isFailure(plain))
    assert.match(String(Exit.isFailure(plain) ? Cause.squash(plain.cause) : undefined),
      /approve PR waits for approval: Approve\?\n  Build passed\n🤖 To approve, rerun with EFFECT_CI_APPROVAL_APPROVE=approved ci run deploy, or EFFECT_CI_APPROVAL=approved for every step/)
  } finally { process.stderr.write = write }
  assert.equal(writes.length, 1)
  assert.ok(writes[0]!.startsWith(approvalRequestMarker))
  assert.deepEqual(JSON.parse(writes[0]!.slice(approvalRequestMarker.length)), { stepId: "approve PR", title: "Approve?", summary: "Build passed", key: "0123456789abcdef" })
  const approved = await Effect.runPromise(environmentApprovalHandler({ EFFECT_CI_APPROVAL_APPROVE_PR: "true" }).request(request))
  // The variable that answered it, for the run's output.
  assert.deepEqual(approved, { decision: "approved", via: "EFFECT_CI_APPROVAL_APPROVE_PR" })
  assert.ok(CIInternal.approvalRequestMarker === approvalRequestMarker)
})

test("F4: a host's step decision answers only the request it showed; a different request on the rerun is reported again", async () => {
  const writes: string[] = []
  const write = process.stderr.write
  process.stderr.write = ((chunk: string) => (writes.push(String(chunk)), true)) as typeof process.stderr.write
  const hosted = (key: string) => environmentApprovalHandler({ EFFECT_CI_HOSTED_APPROVALS: "1", EFFECT_CI_APPROVAL_APPROVE_PR: "true",
    [CIInternal.approvedRequestEnvironmentName("approve PR")]: key })
  try {
    assert.deepEqual(await Effect.runPromise(hosted(request.key).request(request)), { decision: "approved", via: "EFFECT_CI_APPROVAL_APPROVE_PR" })
    const changed = { ...request, summary: "Build passed, and 3 more packages", key: "fedcba9876543210" }
    assert.ok(Exit.isFailure(await Effect.runPromiseExit(hosted(request.key).request(changed))), "the approver never saw this one")
  } finally { process.stderr.write = write }
  assert.equal(writes.length, 1)
  assert.equal(JSON.parse(writes[0]!.slice(approvalRequestMarker.length)).key, "fedcba9876543210", "the host hears the new request")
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

  assert.deepEqual(await Effect.runPromise(environmentApprovalHandler({ EFFECT_CI_APPROVAL: "true" }, prompt).request(request)), { decision: "approved", via: "EFFECT_CI_APPROVAL" })
  const write = process.stderr.write
  process.stderr.write = (() => true) as typeof process.stderr.write
  try {
    assert.ok(Exit.isFailure(await Effect.runPromiseExit(environmentApprovalHandler({ EFFECT_CI_HOSTED_APPROVALS: "1" }, prompt).request(request))))
  } finally { process.stderr.write = write }
  assert.deepEqual(asked, ["Ship?", "Migrate?"])
})

test("an approval command runs as the approver: argv without a shell, without CI.env secrets, its exit decides", async () => {
  const marker = `${process.env.TMPDIR ?? "/tmp"}/effect-ci-approval-${process.pid}`
  const script = `test -z "$NPM_TOKEN" && test -z "$EFFECT_CI_ENV" && test "$NPM_CONFIG_USERCONFIG" = mine && touch ${marker}`
  const npm = { ...request, stepId: "approve", command: ["sh", "-c", script] }
  const prompt = async () => "approved" as const
  const environment = { PATH: process.env.PATH, NPM_TOKEN: "secret", EFFECT_CI_ENV: "NPM_TOKEN", NPM_CONFIG_USERCONFIG: "mine" }

  const approved = await Effect.runPromise(environmentApprovalHandler(environment, prompt).request(npm))
  assert.deepEqual(approved, { decision: "approved" })
  assert.ok(existsSync(marker))
  rmSync(marker)

  // No shell: a value from a registry stays one argument.
  const injected = await Effect.runPromise(environmentApprovalHandler(environment, prompt)
    .request({ ...npm, command: ["echo", `x; touch ${marker}`] }))
  assert.deepEqual(injected, { decision: "approved" })
  assert.ok(!existsSync(marker))

  const failed = await Effect.runPromiseExit(environmentApprovalHandler(environment, prompt).request({ ...npm, command: ["sh", "-c", "exit 3"] }))
  assert.ok(Exit.isFailure(failed))
  assert.match(String(failed.cause), /exited 3/)

  // A rejection runs nothing.
  const rejected = await Effect.runPromise(environmentApprovalHandler(environment, async () => "rejected" as const).request(npm))
  assert.deepEqual(rejected, { decision: "rejected" })
  assert.ok(!existsSync(marker))
})

test("a hosted run never runs an approval command, even when approved by the environment", async () => {
  const marker = `${process.env.TMPDIR ?? "/tmp"}/effect-ci-hosted-${process.pid}`
  const npm = { ...request, stepId: "approve", command: ["touch", marker] }
  const hosted = environmentApprovalHandler({ EFFECT_CI_HOSTED_APPROVALS: "1", EFFECT_CI_APPROVAL: "true" }, async () => "approved")
  assert.equal(hosted.runsCommands, false)
  const exit = await Effect.runPromiseExit(hosted.request(npm))
  assert.ok(Exit.isFailure(exit))
  assert.match(String(exit.cause), /Approve: touch/)
  assert.ok(!existsSync(marker))

  // No terminal and no decision: print the command instead of running it.
  const agent = await Effect.runPromiseExit(environmentApprovalHandler({}).request(npm))
  assert.ok(Exit.isFailure(agent))
  assert.ok(!existsSync(marker))
})
