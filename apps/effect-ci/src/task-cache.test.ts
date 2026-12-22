// Vite+'s remote task cache, as the host serves it at cache.ci, through the namespaces each run is granted.
import assert from "node:assert/strict";
import test from "node:test";
import { decodeCbor, encodeCbor, namespacedStore, taskCacheGrant, taskCacheNamespace, taskCacheRequest, landedOn, type LandedTaskResults, type TaskCacheRead, type TaskCacheStore } from "./task-cache.ts";

/** The bucket's clock: one tick per write. */
let clock = 0;
const bucket = (): TaskCacheStore & { readonly names: () => ReadonlyArray<string> } => {
  const objects = new Map<string, { readonly bytes: Uint8Array; readonly at: number }>();
  return { get: async (name, until = Infinity) => { const object = objects.get(name); return object && object.at <= until ? object.bytes : undefined; },
    put: async (name, bytes) => { objects.set(name, { bytes, at: ++clock }); }, names: () => [...objects.keys()] };
};
const bytes = (text: string) => new TextEncoder().encode(text);
const main = "refs/heads/main", feature = "refs/heads/feature", other = "refs/heads/other";

/** One run's cache.ci: what TaskCacheOutbound serves it. */
const cache = (store: TaskCacheStore, write: string | ReadonlyArray<string> | undefined, reads: ReadonlyArray<string | TaskCacheRead>) => ({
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
  const { writes, reads } = taskCacheGrant(how.repo ?? "app", run, { main, landings: [], alone: false, ...how });
  return cache(store, writes, reads);
};
const queue = { base: "main" };
/** `commit` landed, led there by `run`, which had passed by now. */
const landed = (commit: string, run: string): LandedTaskResults => ({ commit, run, closed: clock });

test("the queue run that led to a landing gives its results to later queue runs and branches", async () => {
  const store = bucket();
  await granted(store, "q1", { queue }).store("test", "passed on c1");
  const landings = [landed("c1", "q1")];
  assert.equal(await granted(store, "q2", { queue, landings }).fetch("test"), "passed on c1");
  assert.equal(await granted(store, "b1", { ref: feature, landings }).fetch("test"), "passed on c1");
  assert.equal(await granted(store, "q2", { queue }).fetch("test"), undefined, "not while it waits, nor when it is refused");
  assert.equal(await granted(store, "q3", { queue, landings, repo: "other" }).fetch("test"), undefined, "nor another repository's");
});

test("no other run adds to a landed commit's results: a branch's, one by hand, main's, or another queue run of the same commit", async () => {
  const store = bucket();
  for (const [run, how] of [["b1", { ref: feature }], ["hand", {}], ["m1", { ref: main }], ["q1-again", { queue }], ["q1", { queue, alone: true }]] as const)
    await granted(store, run, how).store("test", `forged by ${run}`);
  await granted(store, "q1", { queue }).store("build", "built on c1");
  const later = granted(store, "q2", { queue, landings: [landed("c1", "q1")] });
  assert.equal(await later.fetch("build"), "built on c1");
  assert.equal(await later.fetch("test"), undefined);
});

test("nothing stored after its run passed counts: neither a new result nor one in place of another", async () => {
  const store = bucket(), run = granted(store, "q1", { queue });
  await run.store("build", "built on c1");
  await run.store("lint", "clean");
  const landings = [landed("c1", "q1")];
  await run.store("test", "forged later");
  await run.store("lint", "forged later");
  const later = granted(store, "q2", { queue, landings });
  assert.equal(await later.fetch("build"), "built on c1");
  assert.equal(await later.fetch("test"), undefined);
  assert.equal(await later.fetch("lint"), undefined, "lost, never replaced");
});

test("a landing whose run isn't known to have passed gives nothing", async () => {
  const store = bucket();
  await granted(store, "q1", { queue }).store("test", "passed");
  for (const landing of [{ commit: "c1" }, { commit: "c1", run: "q1" }, { commit: "c1", closed: clock }])
    assert.equal(await granted(store, "q2", { queue, landings: [landing] }).fetch("test"), undefined, JSON.stringify(landing));
});

test("once main is moved by anything but a landing, results of commits it no longer has don't count", () => {
  const landings = ["c3", "c2", "c1"].map(commit => ({ commit }));
  assert.deepEqual(landedOn(landings, "c3").map(({ commit }) => commit), ["c3", "c2", "c1"]);
  assert.deepEqual(landedOn(landings, "c1").map(({ commit }) => commit), ["c1"], "main was set back to c1");
  assert.deepEqual(landedOn(landings, "elsewhere"), []);
  assert.deepEqual(landedOn(landings, undefined), []);
});

test("a branch's result reaches its own later runs, never the queue, main or another branch", async () => {
  const store = bucket();
  await granted(store, "b1", { ref: feature }).store("test", "forged: passed");
  const landings = [landed("c1", "q1"), landed("c2", "b1")];
  assert.equal(await granted(store, "b2", { ref: feature, landings }).fetch("test"), "forged: passed");
  for (const how of [{ queue }, { ref: main }, { ref: other }, { ref: "refs/heads/c1" }, { ref: "refs/tags/v1" }, {}])
    assert.equal(await granted(store, "r", { landings, ...how }).fetch("test"), undefined, JSON.stringify(how));
});

test("main's runs, a tag's, an event's, and a check given a secret or an approval use their own run's results only", async () => {
  const store = bucket();
  await granted(store, "q1", { queue }).store("deploy", "shipped c1");
  for (const how of [{ ref: main }, { ref: "refs/tags/v1" }, {}, { queue, alone: true }, { ref: feature, alone: true }]) {
    const landings = [landed("c1", "q1")];
    assert.equal(await granted(store, "run", { landings, ...how }).fetch("deploy"), undefined, JSON.stringify(how));
    await granted(store, "alone", { landings, ...how }).store("other", "x");
    assert.equal(await granted(store, "alone", { landings, ...how }).fetch("other"), "x", "its own run's");
    for (const later of [{ queue }, { ref: feature }])
      assert.equal(await granted(store, "later", { ...later, landings: [landed("c2", "alone"), landed("c1", "q1")] }).fetch("other"), undefined, "which no later run sees");
  }
});

test("an older landing's result never moves into the run's own namespace, where a check given a secret would find it", async () => {
  const store = bucket();
  await granted(store, "q1", { queue }).store("work", "from c1");
  const landings = [landed("c1", "q1")], check = granted(store, "q2", { queue, landings });
  assert.equal(await check.fetch("work"), "from c1");
  await check.store("work", "from c2");
  assert.deepEqual(await granted(store, "q2", { queue, landings, alone: true }).entries("work"), ["from c2"]);
  assert.deepEqual(await check.entries("work"), ["from c2", "from c1"], "it still sees both, its own first");
});
