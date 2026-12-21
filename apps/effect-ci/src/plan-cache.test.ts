// The host's Container plan cache (standalone-worker.ts planCache), for projects the plan sandbox
// refuses: a run reuses a plan whose reads its commit didn't change, from its own namespace or main's.
import assert from "node:assert/strict";
import test from "node:test";
import * as Supersede from "@effect-ci/ci/supersede";
import { reuseNamespacesOf } from "./check-receipts.ts";
import { planCacheOf } from "./plan-cache.ts";
import type { PlanEntry } from "./host-object.ts";
import type { PlannedCheck } from "./standalone-program.ts";

const [A, B, C] = ["a", "b", "c"].map(x => x.repeat(40)) as [string, string, string];
const main = "refs/heads/main";
const check = (target: string): PlannedCheck => ({ target, stepId: target, after: [], optional: false, secrets: [] });
const store = () => {
  const plans = new Map<string, Array<PlanEntry>>();
  return { plans: async (_repo: string, key: string) => plans.get(key) ?? [],
    addPlan: async (_repo: string, key: string, entry: PlanEntry) => { plans.set(key, [entry, ...plans.get(key) ?? []]); } };
};
// B changes what planning read; C doesn't.
const changes = async (from: string, to: string) => Supersede.changesOf(from, to, ![from, to].includes(B) || from === to ? [] : [["M", "a/input.txt"] as const]);
const reads = { files: { "a/input.txt": "f" }, dirs: {} } as never;
const cacheFor = (plans: ReturnType<typeof store>, parameters: { ref: string; revision: string; queue?: { base: string } }, landed = false) =>
  planCacheOf({ store: plans, repo: "demo", revision: parameters.revision, changed: async (reads, from, to) => Supersede.changedInput(reads, await changes(from, to)), readsOf: () => reads,
    key: event => JSON.stringify(["checks-v2", event]), event: "push",
    namespaces: Promise.resolve(reuseNamespacesOf({ trigger: "remote", ...parameters }, main, landed)) });

test("main's landed plan serves later commits that change nothing it read; a branch's or a candidate's never serves main", async () => {
  const plans = store();
  await cacheFor(plans, { ref: "refs/heads/feature", revision: A }).save([check("branch")], "{}", "/workspace/repository");
  await cacheFor(plans, { ref: `refs/effect-ci/queue/main/${A}`, revision: A, queue: { base: "main" } }).save([check("candidate")], "{}", "/workspace/repository");
  assert.equal(await cacheFor(plans, { ref: main, revision: A }, true).lookup(), undefined);
  await cacheFor(plans, { ref: main, revision: A }, true).save([check("test")], "{}", "/workspace/repository");
  assert.deepEqual((await cacheFor(plans, { ref: main, revision: C }, true).lookup())?.map(c => c.target), ["test"]);
  assert.deepEqual((await cacheFor(plans, { ref: "refs/heads/other", revision: C }).lookup())?.map(c => c.target), ["test"]);
  assert.equal(await cacheFor(plans, { ref: main, revision: B }, true).lookup(), undefined, "B changed a file the plan read");
});
