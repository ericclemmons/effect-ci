import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import test from "node:test";
import type { InputEvidence, ReceiptSubject } from "@effect-ci/ci/input-evidence-match";
import { artifactsRepoName, issueHostReceipts, promoteHostReceipts, reuseNamespacesOf, signReceipt, trustedEvidence, verifyReceipt } from "./check-receipts.ts";

const key = () => ({ EFFECT_CI_RECEIPT_KEY: JSON.stringify(generateKeyPairSync("ed25519").privateKey.export({ format: "jwk" })) });
const subject: ReceiptSubject = { repo: "app", workflowId: "walkthrough", stepId: "lint", task: "lint",
  command: "PATH=\"$PATH:$PWD/node_modules/.bin\" vp run -v --cache 'lint'", scope: "inputs" };
const evidence: InputEvidence = { root: ".", inputs: { "src/app.ts": { type: "file", sha256: "a".repeat(64) } }, env: {} };
const main = "refs/heads/main";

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

test("only a host run's own passing checks become receipts the next run of the same files trusts", async () => {
  const added: unknown[] = [];
  const exports = { Host: { getByName: () => ({
    add: async (_repo: string, _key: string, receipt: unknown) => { added.push(receipt); },
    forRepository: async () => added,
  }) } };
  const environment = { ...key(), EFFECT_CI_ARTIFACTS_NAMESPACE: "effect-ci" };
  const parameters = { repository: "https://0123456789abcdef0123456789abcdef.artifacts.cloudflare.net/git/effect-ci/app.git" };
  const { repo: _, ...check } = subject;
  const report = [JSON.stringify({ subject: check, evidence }), "not json", JSON.stringify({ subject: { scope: "other" }, evidence }), ""].join("\n");
  assert.equal(await issueHostReceipts(environment, exports, parameters, "artifacts-app-abc", report, main, "image-a"), 1, "only well-formed lines are signed");
  // A receipt an older host signed for an agent's pass is never trusted, nor one from before namespaces.
  added.push(await signReceipt(environment, { ...subject, repo: "app", namespace: main }, evidence, "service-token:abc.access"));
  added.push(await signReceipt(environment, { ...subject, repo: "app" }, evidence, "host-run:before-namespaces"));
  const trusted = await trustedEvidence(environment, exports, parameters, { own: main, reads: [main] }, "image-a");
  assert.deepEqual(trusted.map(entry => [entry.agent, entry.subject.stepId]), [["host-run:artifacts-app-abc", "lint"]]);
  assert.equal("namespace" in trusted[0]!.subject, false, "the CLI gets the check, not the host's namespace");
  // It passed in one image: no other image's run gets it, nor does a receipt from before images count.
  added.push(await signReceipt(environment, { ...subject, repo: "app", namespace: main }, evidence, "host-run:before-images"));
  assert.deepEqual(await trustedEvidence(environment, exports, parameters, { own: main, reads: [main] }, "image-b"), []);
  // The image is the host's to say, never the report's.
  await issueHostReceipts(environment, exports, parameters, "forged", JSON.stringify({ subject: { ...check, image: "image-b" }, evidence }), main, "image-a");
  assert.deepEqual(await trustedEvidence(environment, exports, parameters, { own: main, reads: [main] }, "image-b"), []);
  // Another repository's run, a host without a key, or a run with no namespace of its own signs nothing.
  assert.equal(await issueHostReceipts(environment, exports, { repository: "https://example.com/acme/app" }, "x", report, main, "image-a"), 0);
  assert.equal(await issueHostReceipts({ EFFECT_CI_ARTIFACTS_NAMESPACE: "effect-ci" }, exports, parameters, "x", report, main, "image-a"), 0);
  assert.equal(await issueHostReceipts(environment, exports, parameters, "x", report, undefined, "image-a"), 0);
});

test("a branch's receipts count only on that branch; the default branch's count everywhere; a queue run's only once it lands", async () => {
  const added: Array<{ claim: { subject: ReceiptSubject } }> = [];
  const exports = { Host: { getByName: () => ({
    add: async (_repo: string, _key: string, receipt: never) => { added.push(receipt); },
    forRepository: async () => added,
  }) } };
  const environment = { ...key(), EFFECT_CI_ARTIFACTS_NAMESPACE: "effect-ci" };
  const parameters = { repository: "https://0123456789abcdef0123456789abcdef.artifacts.cloudflare.net/git/effect-ci/app.git" };
  const line = (stepId: string) => { const { repo: _, ...check } = { ...subject, stepId, task: stepId }; return JSON.stringify({ subject: check, evidence }); };
  const steps = async (namespaces: { own?: string; reads: string[] }) =>
    (await trustedEvidence(environment, exports, parameters, namespaces, "image-a")).map(entry => entry.subject.stepId).sort();
  const feature = "refs/heads/feature", other = "refs/heads/other", queue = "queue:" + "c".repeat(40);
  await issueHostReceipts(environment, exports, parameters, "main-run", line("lint"), main, "image-a");
  await issueHostReceipts(environment, exports, parameters, "feature-run", line("test"), feature, "image-a");
  await issueHostReceipts(environment, exports, parameters, "queue-run", line("build"), queue, "image-a");
  assert.deepEqual(await steps({ own: main, reads: [main] }), ["lint"], "main trusts only main's own");
  assert.deepEqual(await steps({ own: feature, reads: [feature, main] }), ["lint", "test"], "a branch trusts its own and main's");
  assert.deepEqual(await steps({ own: other, reads: [other, main] }), ["lint"], "never another branch's");
  assert.deepEqual(await steps({ own: queue, reads: [queue, main] }), ["build", "lint"]);
  // The candidate landed: main's run of that commit promotes what its queue run proved, re-signed for main.
  assert.equal(await promoteHostReceipts(environment, exports, parameters, queue, main), 1);
  assert.deepEqual(await steps({ own: main, reads: [main] }), ["build", "lint"]);
  // A receipt can't be moved between namespaces without the host re-signing it.
  const forged = added.find(receipt => receipt.claim.subject.namespace === feature)!;
  added.push({ ...forged, claim: { ...forged.claim, subject: { ...forged.claim.subject, namespace: main } } });
  assert.deepEqual(await steps({ own: main, reads: [main] }), ["build", "lint"]);
});

test("each run writes its own namespace and reads its own and the default branch's", () => {
  const sha = "c".repeat(40);
  assert.deepEqual(reuseNamespacesOf({ trigger: "remote", ref: "refs/heads/feature", revision: sha }, main, false),
    { own: "refs/heads/feature", reads: ["refs/heads/feature", main] });
  // The default branch's run of a commit the host landed writes the default branch's, and takes over its commit's queue run.
  assert.deepEqual(reuseNamespacesOf({ trigger: "remote", ref: main, revision: sha }, main, true), { own: main, reads: [main], promote: `queue:${sha}` });
  // Any other run as the default branch (a raw push, POST /runs) only reads it.
  assert.deepEqual(reuseNamespacesOf({ trigger: "remote", ref: main, revision: sha }, main, false), { reads: [main] });
  // A queue candidate's ref is the queue's, never the default branch's: it writes only its own commit's namespace.
  assert.deepEqual(reuseNamespacesOf({ trigger: "remote", ref: `refs/effect-ci/queue/main/${sha}`, revision: sha, queue: { base: "main" } }, main, false),
    { own: `queue:${sha}`, reads: [`queue:${sha}`, main] });
  assert.deepEqual(reuseNamespacesOf({ trigger: "remote", ref: "refs/tags/v1", revision: sha }, main, false), { reads: [main] });
  assert.deepEqual(reuseNamespacesOf({ trigger: "remote", ref: main, revision: sha }, undefined, true), { reads: [] });
});
