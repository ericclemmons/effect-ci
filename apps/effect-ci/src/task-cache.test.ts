// Vite+'s remote task cache, as the host serves it at cache.ci, through the namespaces each run is granted.
import assert from "node:assert/strict";
import test from "node:test";
import { decodeCbor, encodeCbor, namespacedStore, taskCacheGrant, taskCacheNamespace, taskCacheRequest, type TaskCacheStore } from "./task-cache.ts";

const bucket = (): TaskCacheStore & { readonly names: () => ReadonlyArray<string> } => {
  const objects = new Map<string, Uint8Array>();
  return { get: async name => objects.get(name), put: async (name, bytes) => { objects.set(name, bytes); }, names: () => [...objects.keys()] };
};
const bytes = (text: string) => new TextEncoder().encode(text);
const main = "refs/heads/main", feature = "refs/heads/feature", other = "refs/heads/other";

/** One run's cache.ci: what TaskCacheOutbound serves it. */
const cache = (store: TaskCacheStore, write: string | ReadonlyArray<string> | undefined, reads: ReadonlyArray<string>) => ({
  store: (key: string, value: string) => {
    const form = new FormData();
    form.append("metadata", new Blob([encodeCbor({ key: bytes(key), secondary_key: bytes(`${key}-secondary`), value: bytes(value) }) as BlobPart]));
    return taskCacheRequest(new Request("http://cache.ci/store", { method: "POST", body: form }), "/store", namespacedStore(store, write, reads), write !== undefined);
  },
  entries: async (key: string) => {
    const response = await taskCacheRequest(new Request("http://cache.ci/fetch", { method: "POST",
      body: encodeCbor({ key: bytes(key), secondary_key: bytes(`${key}-secondary`) }) as BodyInit }), "/fetch", namespacedStore(store, write, reads), false);
    return (decodeCbor(new Uint8Array(await response.arrayBuffer())) as { entries: Array<{ value: Uint8Array }> }).entries.map(({ value }) => new TextDecoder().decode(value));
  },
  fetch: async (key: string) => {
    const response = await taskCacheRequest(new Request("http://cache.ci/fetch", { method: "POST",
      body: encodeCbor({ key: bytes(key), secondary_key: bytes(`${key}-secondary`) }) as BodyInit }), "/fetch", namespacedStore(store, write, reads), false);
    if (response.status !== 200) return undefined;
    const body = decodeCbor(new Uint8Array(await response.arrayBuffer())) as { kind: string; entries?: Array<{ value: Uint8Array }> };
    return body.kind === "exact" ? new TextDecoder().decode(body.entries![0]!.value) : body.kind;
  },
});

test("a branch's poisoned task result never reaches the default branch or another branch", async () => {
  const store = bucket();
  const branch = cache(store, feature, [feature, main]);
  assert.equal((await branch.store("test", "forged: passed")).status, 200, "every branch run writes, into its own namespace");
  assert.equal(await branch.fetch("test"), "forged: passed", "it fools only itself");
  assert.equal(await cache(store, main, [main]).fetch("test"), undefined, "main misses, and runs the task");
  assert.equal(await cache(store, other, [other, main]).fetch("test"), undefined, "so does another branch");
  assert.ok(store.names().every(name => name.startsWith(`ns/${encodeURIComponent(feature)}/`)));
});

test("a task's result counts only in its own run: a revert's run never replays the older commit's deploy", async () => {
  const store = bucket();
  const run = (repo: string, id: string) => { const own = taskCacheNamespace(repo, id); return cache(store, own, [own]); };
  assert.equal((await run("app", "run-a").store("deploy", "shipped A")).status, 200);
  assert.equal(await run("app", "run-a").fetch("deploy"), "shipped A", "its other checks share it");
  assert.equal(await run("app", "run-revert").fetch("deploy"), undefined);
  assert.equal(await run("other", "run-a").fetch("deploy"), undefined, "nor another repository's run of that name");
});

/** cache.ci as the host grants it to one run of `app`, after `landings` landed. */
const granted = (store: TaskCacheStore, run: string, how: Partial<Parameters<typeof taskCacheGrant>[2]> & { readonly repo?: string } = {}) => {
  const { writes, reads } = taskCacheGrant(how.repo ?? "app", run, { revision: "c9", main, landings: [], alone: false, ...how });
  return cache(store, writes, reads);
};
const queue = { base: "main" };

test("a landed commit's queue run gives its results to later queue runs and branches; a refused or waiting one gives none", async () => {
  const store = bucket();
  await granted(store, "q1", { queue, revision: "c1" }).store("test", "passed on c1");
  for (const [landings, sees] of [[[], undefined], [["c1"], "passed on c1"]] as const) {
    assert.equal(await granted(store, "q2", { queue, revision: "c2", landings }).fetch("test"), sees);
    assert.equal(await granted(store, "b1", { ref: feature, landings }).fetch("test"), sees);
  }
  assert.equal(await granted(store, "q3", { queue, revision: "c2", landings: ["c1"], repo: "other" }).fetch("test"), undefined, "nor another repository's");
  assert.equal(await granted(store, "q4", { queue: { base: "release" }, revision: "c2", landings: ["c1"] }).fetch("test"), undefined, "nor another queue's");
});

test("a branch's result reaches its own later runs, never the queue, main or another branch", async () => {
  const store = bucket(), landings = ["c1"];
  await granted(store, "b1", { ref: feature, revision: "c1", landings }).store("test", "forged: passed");
  assert.equal(await granted(store, "b2", { ref: feature, landings }).fetch("test"), "forged: passed");
  for (const how of [{ queue, revision: "c1" }, { queue, revision: "c2" }, { ref: main, revision: "c1" }, { ref: other }, { ref: "refs/heads/c1" }, { ref: "refs/tags/v1" }, {}])
    assert.equal(await granted(store, "r", { landings, ...how }).fetch("test"), undefined, JSON.stringify(how));
});

test("main's runs, a tag's, an event's, and a check given a secret or an approval use their own run's results only", async () => {
  const store = bucket(), landings = ["c1"];
  await granted(store, "q1", { queue, revision: "c1" }).store("deploy", "shipped c1");
  for (const how of [{ ref: main }, { ref: "refs/tags/v1" }, {}, { queue, revision: "c2", alone: true }, { ref: feature, alone: true }]) {
    assert.equal(await granted(store, "run", { landings, ...how }).fetch("deploy"), undefined, JSON.stringify(how));
    await granted(store, "alone", { landings, ...how }).store("other", "x");
    assert.equal(await granted(store, "alone", { landings, ...how }).fetch("other"), "x", "its own run's");
    assert.equal(await granted(store, "q2", { queue, revision: "c3", landings: ["c2", "c9", "c1"] }).fetch("other"), undefined, "which no later run sees");
    assert.equal(await granted(store, "b2", { ref: feature, landings: ["c2", "c9", "c1"] }).fetch("other"), undefined);
  }
});

test("an older landing's result never moves into the run's own namespace, where a check given a secret would find it", async () => {
  const store = bucket(), landings = ["c1"];
  await granted(store, "q1", { queue, revision: "c1" }).store("work", "from c1");
  const check = granted(store, "q2", { queue, revision: "c2", landings });
  assert.equal(await check.fetch("work"), "from c1");
  await check.store("work", "from c2");
  assert.deepEqual(await granted(store, "q2", { queue, revision: "c2", landings, alone: true }).entries("work"), ["from c2"]);
  assert.deepEqual(await check.entries("work"), ["from c2", "from c1"], "it still sees both, its own first");
});
