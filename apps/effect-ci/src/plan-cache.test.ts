// The host's plan cache (standalone-worker.ts planCache): a run reuses a plan whose reads its
// commit didn't change, from its own namespace or the default branch's; and main's run of a
// commit its merge queue landed reuses what that queue run planned for main's event.
import assert from "node:assert/strict";
import test from "node:test";
import * as Supersede from "@effect-ci/ci/supersede";
import { reuseNamespacesOf } from "./check-receipts.ts";
import { planCacheOf } from "./plan-cache.ts";
import type { PlanEntry } from "./check-receipts-store.ts";
import type { PlannedCheck } from "./standalone-program.ts";

const [A, B] = ["a", "b"].map(x => x.repeat(40)) as [string, string];
const main = "refs/heads/main";
const check = (target: string): PlannedCheck => ({ target, stepId: target, after: [], optional: false, secrets: [] });
const store = () => {
  const plans = new Map<string, Array<PlanEntry>>();
  return { plans: async (_repo: string, key: string) => plans.get(key) ?? [],
    addPlan: async (_repo: string, key: string, entry: PlanEntry) => { plans.set(key, [entry, ...plans.get(key) ?? []]); } };
};
// Every commit changes what planning read, so only the exact commit's plan counts.
const changes = async (from: string, to: string) => Supersede.changesOf(from, to, from === to ? [] : [["M", "a/input.txt"] as const]);
const reads = { files: { "a/input.txt": "f" }, dirs: {} } as never;
const cacheFor = (plans: ReturnType<typeof store>, parameters: { ref: string; revision: string; queue?: { base: string } }, landed = false) =>
  planCacheOf({ store: plans, repo: "demo", revision: parameters.revision, changed: async (reads, from, to) => Supersede.changedInput(reads, await changes(from, to)), readsOf: () => reads,
    // The event is the only part of the key that differs between a queue run and main's run.
    key: event => JSON.stringify(["checks-v2", event]), event: parameters.queue ? "merge_group" : "push",
    ...(parameters.queue ? { landingEvent: "push" } : {}),
    namespaces: Promise.resolve(reuseNamespacesOf({ trigger: "remote", ...parameters }, main, landed)) });

test("main's run of a commit its merge queue landed borrows the checks that queue run planned for main's event: no plan Container", async () => {
  const plans = store();
  const queue = cacheFor(plans, { ref: `refs/effect-ci/queue/main/${B}`, revision: B, queue: { base: "main" } });
  assert.equal(await queue.lookup(), undefined);
  // On main, a push also forks deploy (CI.when): the queue run plans both events from one plan.
  await queue.save([check("test")], "{}", "/workspace/repository", [check("test"), check("deploy")]);
  assert.deepEqual((await cacheFor(plans, { ref: main, revision: B }, true).lookup())?.map(c => c.target), ["test", "deploy"],
    "main's own event's checks, not the candidate's");
  assert.equal(await cacheFor(plans, { ref: main, revision: B }, false).lookup(), undefined, "a raw push of B as main isn't landed: it plans");
  assert.equal(await cacheFor(plans, { ref: "refs/heads/feature", revision: B }).lookup(), undefined, "a branch never reads a candidate's plans");
  assert.equal(await cacheFor(plans, { ref: main, revision: A }, true).lookup(), undefined, "another commit isn't what the queue planned");
});
