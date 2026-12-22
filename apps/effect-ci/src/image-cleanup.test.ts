// The host's real records (host-object.ts, on in-memory storage) and its real cleanup (host-images.ts), in the
// order standalone-worker.ts calls them, against a registry that deletes by tag, as Cloudflare's does.
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
registerHooks({ resolve: (specifier, context, next) => specifier === "cloudflare:workers"
  ? { url: "data:text/javascript,export const tracing={startSpan:()=>({spanContext(){},setAttribute(){},end(){}}),withActiveSpan:(_,work)=>work()};export class DurableObject{constructor(ctx,env){this.ctx=ctx;this.env=env}}", shortCircuit: true } : next(specifier, context) });
const { Host } = await import("./host-object.ts") as any;
const { deleteImages, registry, staleImages } = await import("./host-images.ts");

const day = 86_400_000, target = registry("acct", "effect-ci"), credential = { username: "u", password: "p" };
const digest = (x: string) => `sha256:${x.repeat(64)}`, ref = (d: string) => `registry.cloudflare.com/${target.repository}@${d}`;
const make = () => {
  const records = new Map<string, any>(), tags = new Map<string, string>();
  let down = false;
  const storage = {
    get: async (key: string) => records.get(key), delete: async (key: string) => records.delete(key),
    put: async (key: string, value: unknown) => { records.set(key, value); },
    list: async ({ prefix }: { prefix: string }) => new Map([...records].filter(([key]) => key.startsWith(prefix))),
  };
  /** `down`: it deletes the tag, and the answer never arrives. */
  const fetcher = (async (url: string, init?: RequestInit) => {
    assert.equal(init?.method, "DELETE");
    tags.delete(url.split("/").pop()!);
    if (down) throw new Error("timeout");
    return new Response(null, { status: 204 });
  }) as typeof fetch;
  const store = new Host({ storage, exports: {} }, {});
  return { store, tags, down: (now: boolean) => { down = now; },
    push: async (name: string, d: string, at: number) => { tags.set(name, d); await store.recordImage(name, ref(d), at); },
    /** `between`: what a run does once the stale images are listed. */
    prune: async (keep: string, now: number, between?: () => Promise<unknown>) => {
      const stale = new Map(staleImages(await store.builtImages(), keep, now).map(image => [image.name, image.usedAt]));
      await between?.();
      return deleteImages(target, [...stale.keys()], name => store.forgetImage(name, stale.get(name)), credential, fetcher);
    },
    starts: async (name: string, now: number) => {
      const used = await store.useImage(name, now);
      return used === undefined ? "built again" : [...tags.values()].some(d => ref(d) === used) ? "starts" : "recorded but gone";
    },
    dependencies: async (name: string, d: string, now: number) => {
      tags.set(name, d);
      await store.setDependencyImage("repo", { name, ref: ref(d), key: name }, now);
      await deleteImages(target, await store.replacedDependencyImages(now - day), unused => store.forgetDependencyImage(unused), credential, fetcher);
      return [...tags].map(([tag, at]) => `${tag}=${at.slice(7, 8)}`).join(" ");
    } };
};

test("a stale image goes alone: one in use with the same digest stays, another repository's or the one just built", async () => {
  const host = make();
  await host.push("image-a", digest("a"), 0);
  await host.push("image-b", digest("a"), 0);
  await host.store.useImage("image-b", 14 * day);
  await host.push("image-new", digest("a"), 15 * day);
  assert.deepEqual(await host.prune("image-new", 15 * day), ["image-a"]);
  assert.deepEqual([...host.tags.keys()], ["image-b", "image-new"]);
  assert.deepEqual([await host.starts("image-a", 15 * day), await host.starts("image-b", 15 * day), await host.starts("image-new", 15 * day)], ["built again", "starts", "starts"]);
});

test("a cleanup that fails partway leaves no record of a deleted image", async () => {
  const host = make();
  await host.push("image-one", digest("a"), 0);
  await host.push("image-two", digest("b"), 0);
  host.down(true);
  await assert.rejects(host.prune("image-new", 15 * day), /timeout/);
  assert.equal(host.tags.size, 1);
  host.down(false);
  const gone = ["image-one", "image-two"].find(name => !host.tags.has(name))!;
  assert.equal(await host.starts(gone, 15 * day), "built again");
  // The rest is still known, and goes next time.
  assert.equal((await host.prune("image-new", 15 * day)).length, 1);
  assert.equal(host.tags.size, 0);
});

test("an image a run starts while the cleanup runs stays", async () => {
  const host = make();
  await host.push("image-a", digest("a"), 0);
  assert.deepEqual(await host.prune("image-new", 15 * day, () => host.store.useImage("image-a", 15 * day)), []);
  assert.equal(await host.starts("image-a", 15 * day), "starts");
});

test("a replaced dependency image goes a day later, by its own name, and never the one in use", async () => {
  const host = make();
  await host.dependencies("A", digest("a"), 0);
  assert.equal(await host.dependencies("B", digest("b"), day), "A=a B=b");
  // A's dependencies again, built to other bytes, then to the same ones.
  assert.equal(await host.dependencies("A", digest("d"), 3 * day), "A=d B=b");
  assert.equal(await host.dependencies("A", digest("d"), 5 * day), "A=d");
  // Two dependency images with one digest.
  assert.equal(await host.dependencies("C", digest("d"), 6 * day), "A=d C=d");
  assert.equal(await host.dependencies("C", digest("d"), 8 * day), "C=d");
});
