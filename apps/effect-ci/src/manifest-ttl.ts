// COST-GUARD: workflow manifests (plan-manifest.ts) were kept forever, one per commit. A
// manifest is made again on a miss, so one past `manifestTtl` goes: each write sweeps a few.

/** The storage calls this needs (a Durable Object's `ctx.storage`). */
export interface ManifestStorage {
  put(key: string, value: unknown): Promise<void>;
  delete(keys: string[]): Promise<number>;
  list<T>(options: { prefix: string; end?: string; limit?: number }): Promise<Map<string, T>>;
}

export const manifestTtl = 14 * 24 * 60 * 60 * 1000;
const sweepLimit = 64;
const stamp = (time: number) => String(time).padStart(15, "0");

/** Store `manifest` under `key`, stamped `now`; drop manifests stored before `now - manifestTtl`. */
export const putManifest = async (storage: ManifestStorage, key: string, manifest: unknown, now: number) => {
  await storage.put(key, manifest);
  await storage.put(`#manifest-at/${stamp(now)}/${key}`, key);
  const expired = await storage.list<string>({ prefix: "#manifest-at/", end: `#manifest-at/${stamp(now - manifestTtl)}`, limit: sweepLimit });
  if (expired.size) await storage.delete([...expired.keys(), ...expired.values()]);
};
