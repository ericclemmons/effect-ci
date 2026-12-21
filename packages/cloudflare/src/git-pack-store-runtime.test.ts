import assert from "node:assert/strict"
import { realpathSync } from "node:fs"
import { createRequire } from "node:module"
import test from "node:test"

// The real GitPackStore over Durable Object RPC: a ~3.5 MB pack (rows stop at 2 MB) comes back whole,
// and of three concurrent takes only the first is told to fetch.
test("GitPackStore keeps a pack bigger than a SQLite value and hands it to the takes that waited", { timeout: 60_000 }, async () => {
  const require = createRequire(import.meta.url)
  const plugin = realpathSync(new URL("../../../apps/effect-ci/node_modules/@cloudflare/vite-plugin", import.meta.url))
  const { build } = require(require.resolve("esbuild", { paths: [plugin] }))
  const { Miniflare } = require(require.resolve("miniflare", { paths: [plugin] }))
  const bundle = await build({ stdin: { resolveDir: new URL(".", import.meta.url).pathname, loader: "ts", contents: `
    export {GitPackStore} from './git-pack-store.ts';
    export default{async fetch(request,env,ctx){
      const store=ctx.exports.GitPackStore.getByName('repo:key');
      const pack=new Uint8Array(3.5*1024*1024).map((_, i)=>i%251);
      const takes=[store.take(),store.take(),store.take()];
      const first=await takes[0];
      await new Promise(resolve=>setTimeout(resolve,100));
      await store.put(pack);
      const rest=await Promise.all(takes.slice(1));
      const later=await store.take();
      const same=bytes=>bytes!==undefined&&bytes.byteLength===pack.byteLength&&bytes.every((b,i)=>b===pack[i]);
      return Response.json({first:first===undefined,rest:rest.map(same),later:same(later)});}}
  ` }, bundle: true, write: false, format: "esm", target: "esnext", conditions: ["workerd", "import"], external: ["cloudflare:*", "node:*"] })
  const runtime = new Miniflare({ workers: [{ config: {
    name: "git-pack-store-runtime", compatibilityDate: "2026-10-07", compatibilityFlags: ["nodejs_compat"],
    manifest: { mainModule: "index.js", modules: { "index.js": { type: "esm", contents: bundle.outputFiles[0].text } } },
    exports: { GitPackStore: { type: "durable-object", storage: "sqlite" } },
  } }] })
  try {
    assert.deepEqual(await (await runtime.dispatchFetch("https://fixture.invalid")).json(), { first: true, rest: [true, true], later: true })
  } finally { await runtime.dispose() }
})

// Main's base pack: pinned past the hour, unpinned (and gone) when main moves; the pointer
// remembers which commit's pack is pinned.
test("GitPackStore pins main's base pack, drops it once unpinned, and swaps the pinned commit", { timeout: 60_000 }, async () => {
  const require = createRequire(import.meta.url)
  const plugin = realpathSync(new URL("../../../apps/effect-ci/node_modules/@cloudflare/vite-plugin", import.meta.url))
  const { build } = require(require.resolve("esbuild", { paths: [plugin] }))
  const { Miniflare } = require(require.resolve("miniflare", { paths: [plugin] }))
  const bundle = await build({ stdin: { resolveDir: new URL(".", import.meta.url).pathname, loader: "ts", contents: `
    export {GitPackStore} from './git-pack-store.ts';
    export default{async fetch(request,env,ctx){
      const packs=name=>ctx.exports.GitPackStore.getByName(name);
      const base=packs('repo:base');
      await base.take(); await base.put(new Uint8Array([1,2,3])); await base.pin();
      const again=packs('repo:refill'); await again.pin(); await again.take(); await again.put(new Uint8Array([4]));
      await new Promise(resolve=>setTimeout(resolve,300));
      const pinned=[await base.has(), await again.has()];
      await base.unpin(50);
      await new Promise(resolve=>setTimeout(resolve,1500));
      const unpinned=await base.has();
      const pointer=packs('repo:main-base');
      const swaps=[await pointer.swapBase('a'), await pointer.swapBase('b')];
      return Response.json({pinned,unpinned,swaps});}}
  ` }, bundle: true, write: false, format: "esm", target: "esnext", conditions: ["workerd", "import"], external: ["cloudflare:*", "node:*"] })
  const runtime = new Miniflare({ workers: [{ config: {
    name: "git-pack-store-pins", compatibilityDate: "2026-10-07", compatibilityFlags: ["nodejs_compat"],
    manifest: { mainModule: "index.js", modules: { "index.js": { type: "esm", contents: bundle.outputFiles[0].text } } },
    exports: { GitPackStore: { type: "durable-object", storage: "sqlite" } },
  } }] })
  try {
    assert.deepEqual(await (await runtime.dispatchFetch("https://fixture.invalid")).json(), { pinned: [true, true], unpinned: false, swaps: [null, "a"] })
  } finally { await runtime.dispose() }
})
