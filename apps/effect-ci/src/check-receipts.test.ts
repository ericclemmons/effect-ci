import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import test from "node:test";
import type { InputEvidence, ReceiptSubject } from "@effect-ci-testbed/ci/input-evidence-match";
import { artifactsRepoName, receiptIdentityAllowed, signReceipt, verifyReceipt } from "./check-receipts.ts";

const key = () => ({ EFFECT_CI_RECEIPT_KEY: JSON.stringify(generateKeyPairSync("ed25519").privateKey.export({ format: "jwk" })) });
const subject: ReceiptSubject = { repo: "app", workflowId: "walkthrough", stepId: "lint", task: "lint",
  command: "PATH=\"$PATH:$PWD/node_modules/.bin\" vp run -v --cache 'lint'", scope: "inputs" };
const evidence: InputEvidence = { root: ".", inputs: { "src/app.ts": { type: "file", sha256: "a".repeat(64) } }, env: {} };

test("the host trusts only receipts it signed, for the same subject and evidence", async () => {
  const host = key();
  const receipt = await signReceipt(host, subject, evidence, "service-token:abc.access");
  assert.equal(receipt.claim.agent, "service-token:abc.access");
  assert.equal(await verifyReceipt(host, subject, receipt), true);
  // Another host's key (or an agent's own key) is not trusted.
  assert.equal(await verifyReceipt(key(), subject, receipt), false);
  // A receipt does not move to another repository or check.
  assert.equal(await verifyReceipt(host, { ...subject, repo: "other" }, receipt), false);
  assert.equal(await verifyReceipt(host, { ...subject, stepId: "typecheck" }, receipt), false);
  // Evidence swapped after signing no longer matches the signed digest.
  const swapped = { ...receipt, evidence: { ...evidence, inputs: {} } };
  assert.equal(await verifyReceipt(host, subject, swapped), false);
  // Nor does an edited claim.
  assert.equal(await verifyReceipt(host, subject, { ...receipt, claim: { ...receipt.claim, agent: "someone-else" } }), false);
  // Without a key, nothing is trusted.
  assert.equal(await verifyReceipt({}, subject, receipt), false);
});

test("a run's Artifacts repository name comes from its remote in this namespace", () => {
  const remote = "https://0123456789abcdef0123456789abcdef.artifacts.cloudflare.net/git/effect-ci/my-app.git";
  assert.equal(artifactsRepoName(remote, "effect-ci"), "my-app");
  assert.equal(artifactsRepoName(remote, "another"), undefined);
  assert.equal(artifactsRepoName("https://github.com/acme/app.git", "effect-ci"), undefined);
});

test("only listed identities may submit evidence; unset means none", () => {
  const environment = { EFFECT_CI_RECEIPT_IDENTITIES: "Ops@Example.com, service-token:abc.access" };
  assert.equal(receiptIdentityAllowed(environment, "ops@example.com"), true);
  assert.equal(receiptIdentityAllowed(environment, "service-token:abc.access"), true);
  // Someone else Access admits, such as a broader email-domain policy.
  assert.equal(receiptIdentityAllowed(environment, "contractor@example.com"), false);
  assert.equal(receiptIdentityAllowed(environment, "service-token:other.access"), false);
  assert.equal(receiptIdentityAllowed({}, "ops@example.com"), false);
});
