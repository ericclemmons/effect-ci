import assert from "node:assert/strict";
import test from "node:test";
import { manifestTtl, putManifest, type ManifestStorage } from "./manifest-ttl.ts";

const memory = () => {
  const data = new Map<string, unknown>();
  const storage: ManifestStorage = {
    put: async (key, value) => { data.set(key, value); },
    delete: async keys => keys.filter(key => data.delete(key)).length,
    list: async <T>({ prefix, end, limit }: { prefix: string; end?: string; limit?: number }) =>
      new Map([...data].filter(([key]) => key.startsWith(prefix) && (end === undefined || key < end)).sort(([a], [b]) => a < b ? -1 : 1)
        .slice(0, limit) as Array<[string, T]>),
  };
  return { data, storage };
};

test("a manifest older than its TTL goes at the next write; a newer one stays", async () => {
  const { data, storage } = memory();
  const day = 24 * 60 * 60 * 1000;
  await putManifest(storage, "#manifest/demo/old", { plan: 1 }, 0);
  await putManifest(storage, "#manifest/demo/recent", { plan: 2 }, manifestTtl - day);
  assert.ok(data.has("#manifest/demo/old"), "not yet expired");
  await putManifest(storage, "#manifest/demo/new", { plan: 3 }, manifestTtl + day);
  assert.equal(data.has("#manifest/demo/old"), false);
  assert.deepEqual([...data.keys()].filter(key => key.startsWith("#manifest/")).sort(), ["#manifest/demo/new", "#manifest/demo/recent"]);
  assert.equal([...data.keys()].filter(key => key.startsWith("#manifest-at/")).length, 2);
});
