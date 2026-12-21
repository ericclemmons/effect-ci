// A commit's workflow manifest (plan-manifest.ts): made once, then read from the store, never re-made.
import assert from "node:assert/strict";
import test from "node:test";
import { workflowManifest, type WorkflowManifest } from "./plan-manifest.ts";

const stored: WorkflowManifest = { planned: { plan: { plan: { nodes: [] } }, targets: {} }, reads: [".agents/ci.ts"], dirs: [], goals: [], on: { default: ["Push"] } };
const unused = new Proxy({}, { get: () => { throw new Error("made again"); } }) as never;

test("a stored manifest is read, not made again, and keyed by the commit's own revision", async () => {
  const keys: Array<string> = [];
  const store = { manifest: async (_: string, key: string) => (keys.push(key), stored), setManifest: async () => { throw new Error("stored again"); } };
  const options = { loader: unused, artifacts: unused, store, repo: "r", workflowPath: ".agents/ci.ts", goals: [], cwd: "/w" };
  assert.equal(await workflowManifest({ ...options, revision: "a".repeat(40) }), stored);
  assert.equal(await workflowManifest({ ...options, revision: "a".repeat(40) }), stored);
  await workflowManifest({ ...options, revision: "b".repeat(40) });
  assert.equal(keys.length, 2, "the second ask for one commit is answered in-isolate");
  assert.ok(keys[0]!.includes("a".repeat(40)) && keys[1]!.includes("b".repeat(40)));
});
