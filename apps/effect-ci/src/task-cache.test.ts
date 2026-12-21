// Vite+'s remote task cache, as the host serves it at cache.ci, through namespaces: a run stores
// into its own and reads only that, so it can poison only itself.
import assert from "node:assert/strict";
import test from "node:test";
import { decodeCbor, encodeCbor, namespacedStore, taskCacheNamespace, taskCacheRequest, type TaskCacheStore } from "./task-cache.ts";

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

test("a task's result counts only in its own run: a revert's run never replays the older commit's deploy", async () => {
  const store = bucket();
  const run = (repo: string, id: string) => { const own = taskCacheNamespace(repo, id); return cache(store, own, [own]); };
  assert.equal((await run("app", "run-a").store("deploy", "shipped A")).status, 200);
  assert.equal(await run("app", "run-a").fetch("deploy"), "shipped A", "its other checks share it");
  assert.equal(await run("app", "run-revert").fetch("deploy"), undefined);
  assert.equal(await run("other", "run-a").fetch("deploy"), undefined, "nor another repository's run of that name");
});
