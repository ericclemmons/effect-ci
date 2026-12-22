import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import * as CI from "@effect-ci/ci"
import { identifyFlywheel, repository, command, buildBytes, verifyBuild, digest } from "./flywheel-identity.ts"
import trust from "./flywheel-trust.ts"
import { verifyEnrolledCheckEvidence, type HostedCheckIdentity } from "../../../../packages/cloudflare/src/check-evidence.ts"

const revision = "a".repeat(40)
const request: CI.CheckCacheRequest = { workflowId: "release-flywheel", stepId: "worker-tests", command,
  workspace: CI.Workspace.local("/lab"),
  event: { _tag: "Push", raw: { provider: "github" }, sha: revision, source: { kind: "git", repository, revision } } }
const read = async (path: string) => readFileSync(new URL(`../../../../examples/release-flywheel/${path}`, import.meta.url), "utf8")
const runtime = async () => JSON.stringify({ node: "24.22.1", v8: "13.6.233.17-node.40" })

test("identities use prepared bytes and measured runtime; reviewed fixture is the eligibility boundary", async () => {
  const identity = await identifyFlywheel(request, read, runtime, trust.sourceDigest)
  assert.ok(identity)
  assert.equal(identity.sourceDigest, trust.sourceDigest)
  assert.equal(await identifyFlywheel(request, async path => (await read(path)) + "// changed", runtime, trust.sourceDigest), undefined)
  assert.equal(await identifyFlywheel(request, async () => undefined, runtime, trust.sourceDigest), undefined)
  assert.equal(await identifyFlywheel({ ...request, stepId: "deploy" }, read, runtime, trust.sourceDigest), undefined)
  assert.equal(await identifyFlywheel({ ...request, command: "node deploy.js" }, read, runtime, trust.sourceDigest), undefined)
  const changed = await identifyFlywheel(request, read, async () => JSON.stringify({ node: "24.23.0", v8: "changed" }), trust.sourceDigest)
  assert.notEqual(changed?.toolchainDigest, identity.toolchainDigest)
})

test("signed upload receipt binds the exact tested module, commit and candidate version", async () => {
  const keys = await crypto.subtle.generateKey("Ed25519", false, ["sign", "verify"]) as CryptoKeyPair
  const module = await read("worker.mjs")
  const body = { version: "12345678-1234-1234-1234-123456789012", revision, moduleDigest: await digest(module) }
  const receipt = { ...body, signature: Buffer.from(await crypto.subtle.sign("Ed25519", keys.privateKey, buildBytes(body))).toString("base64url") }
  assert.equal(await verifyBuild(receipt, revision, module, keys.publicKey), true)
  assert.equal(await verifyBuild(receipt, "b".repeat(40), module, keys.publicKey), false)
  assert.equal(await verifyBuild(receipt, revision, module + "// changed", keys.publicKey), false)
  assert.equal(await verifyBuild({ ...receipt, version: "22345678-1234-1234-1234-123456789012" }, revision, module, keys.publicKey), false)
  assert.equal(await verifyBuild({ ...receipt, signature: "A".repeat(86) }, revision, module, keys.publicKey), false)
})


test("recorded native journey retains a valid exact-input signature, four health gates and independent cleanup proof", async () => {
  const proof = (name: string) => JSON.parse(readFileSync(new URL(`../../../../examples/release-flywheel/proof/${name}.json`, import.meta.url), "utf8"))
  const record = proof("cf_79311e782345e200e1cda85a4b2eb3719ec810403666f9101c2db82a005f5bfc")
  assert.equal(record.journeyComplete, true)
  assert.equal(record.assertionResult, "passed")
  const sourceRevision = record.local.revision
  const liveIdentity = await identifyFlywheel({ ...request, event: { _tag: "Push", raw: { provider: "github" }, sha: sourceRevision,
    source: { kind: "git", repository, revision: sourceRevision } } }, read,
    async () => JSON.stringify(record.local.toolchain), trust.sourceDigest)
  assert.ok(liveIdentity)
  // The repository's URL before its rename, and the command before it used the PATH, were part of the signed identity and the v1 policy.
  const recordedIdentity = {
    ...liveIdentity,
    repository: record.evidence.envelope.identity.repository,
    command: record.evidence.envelope.identity.command,
    policyDigest: "9cb93cfc27b4ac6d7a178df73423bec3faa6d4ba34f0f0cfb7f00481ccf067b5",
  }
  const key = await crypto.subtle.importKey("jwk", trust.publicKey, "Ed25519", false, ["verify"])
  const envelope = JSON.stringify(record.evidence.envelope)
  const verify = (expected: HostedCheckIdentity) => verifyEnrolledCheckEvidence(envelope, expected,
    [{ keyId: trust.keyId, publicKey: key, repository: expected.repository, checks: [{ workflowId: expected.workflowId,
      stepId: expected.stepId, command: expected.command, policyDigest: expected.policyDigest }] }])
  assert.equal(await verify(liveIdentity), false)
  assert.equal(await verify(recordedIdentity), true)
  const release = record.release.output.release
  assert.deepEqual(release.promotions, [10, 25, 75, 100])
  for (const phase of release.promotions) {
    const gate = release.observations.filter((point: any) => point.phase === phase).at(-1)
    assert.equal(gate.status, "advance")
    assert.equal(gate.failures, 0)
    assert.ok(gate.trials >= 5000)
  }
  assert.equal(record.approval.payload.actor, "agent-on-user-delegation")
  assert.equal(record.release.output.checkReused, true)
  assert.equal(record.release.nativeSteps.some((step: any) => step.name === 'command:["worker-tests",1]-1'), false)
  assert.ok(record.release.nativeSteps.some((step: any) => step.name === 'command:["build",1]-1' && step.success))
  const restored = proof("restoration")
  assert.equal(restored.assertionResult, "passed")
  assert.equal(restored.health.healthy, true)
  assert.equal(restored.deployment.id, release.restored.id)
  assert.deepEqual(restored.deployment.versions.map((item: any) => ({ version: item.version_id, percentage: item.percentage })), release.restored.versions)
})
