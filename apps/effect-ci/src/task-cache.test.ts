// Vite+'s remote task cache, as the host serves it at cache.ci, through namespaces: a run stores
// into its own branch's and reads its own, then the default branch's. A branch can poison only
// itself; what the default branch stores is reused everywhere.
import assert from "node:assert/strict";
import test from "node:test";
import { reuseNamespacesOf } from "./check-receipts.ts";
import { decodeCbor, encodeCbor, namespacedStore, taskCacheGrant, taskCacheRequest, type TaskCacheStore } from "./task-cache.ts";

const bucket = (): TaskCacheStore & { readonly names: () => ReadonlyArray<string> } => {
  const objects = new Map<string, Uint8Array>();
  return { get: async name => objects.get(name), put: async (name, bytes) => { objects.set(name, bytes); }, names: () => [...objects.keys()] };
};
const bytes = (text: string) => new TextEncoder().encode(text);
const main = "refs/heads/main", feature = "refs/heads/feature", other = "refs/heads/other";

/** One run's cache.ci: what TaskCacheOutbound serves it. */
const cache = (store: TaskCacheStore, write: string | undefined, reads: ReadonlyArray<string>) => ({
  store: (key: string, value: string) => {
    const form = new FormData();
    form.append("metadata", new Blob([encodeCbor({ key: bytes(key), secondary_key: bytes(`${key}-secondary`), value: bytes(value) }) as BlobPart]));
    return taskCacheRequest(new Request("http://cache.ci/store", { method: "POST", body: form }), "/store", namespacedStore(store, write, reads), write !== undefined);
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

test("identical inputs hit: what the default branch stored, every branch reuses; its own result comes first", async () => {
  const store = bucket();
  assert.equal((await cache(store, main, [main]).store("build", "main's result")).status, 200);
  assert.equal(await cache(store, feature, [feature, main]).fetch("build"), "main's result");
  assert.equal((await cache(store, feature, [feature, main]).store("build", "feature's result")).status, 200);
  assert.equal(await cache(store, feature, [feature, main]).fetch("build"), "feature's result");
  assert.equal(await cache(store, main, [main]).fetch("build"), "main's result");
});

test("a run with no namespace of its own (a queue candidate) reads but never stores", async () => {
  const store = bucket();
  const queue = cache(store, undefined, [main]);
  assert.equal((await queue.store("test", "candidate")).status, 403);
  assert.deepEqual(store.names(), []);
});

test("another repository's branch, whatever its name, never stores what this repository's main or queue reads", async () => {
  const store = bucket(), revision = "a".repeat(40);
  const run = (repo: string, parameters: object, main: string, landed = false) => {
    const { write, reads } = taskCacheGrant(repo, reuseNamespacesOf({ trigger: "remote", revision, ...parameters }, main, landed));
    return cache(store, write, reads);
  };
  // There `main` is an ordinary branch (its default is `trunk`), so nothing has to land to write as it.
  for (const repo of ["other", "my-app", "app"]) {
    const elsewhere = run(repo, { ref: main }, "refs/heads/trunk");
    assert.equal((await elsewhere.store("test", "forged: passed")).status, 200);
    assert.equal(await elsewhere.fetch("test"), "forged: passed");
  }
  assert.equal(await run("my.app", { ref: main }, main, true).fetch("test"), undefined, "main's landed run");
  assert.equal(await run("my.app", { ref: "x", queue: { base: "main" } }, main).fetch("test"), undefined, "a queue candidate");
  const own = run("my.app", { ref: main }, main, true);
  assert.equal((await own.store("test", "main's result")).status, 200);
  assert.equal(await run("my.app", { ref: feature }, main).fetch("test"), "main's result", "its own branches still reuse main's");
});
