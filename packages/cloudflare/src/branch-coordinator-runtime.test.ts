import assert from "node:assert/strict"
import { realpathSync } from "node:fs"
import { createRequire } from "node:module"
import test from "node:test"

// The real BranchCoordinator pushes a new head, a finished attempt and a run's end to the Containers
// that watch it, over real Durable Object RPC.
test("BranchCoordinator pushes its events to watching Containers", { timeout: 60_000 }, async () => {
  const require = createRequire(import.meta.url)
  const plugin = realpathSync(new URL("../../../apps/effect-ci/node_modules/@cloudflare/vite-plugin", import.meta.url))
  const { build } = require(require.resolve("esbuild", { paths: [plugin] }))
  const { Miniflare } = require(require.resolve("miniflare", { paths: [plugin] }))
  const bundle = await build({ stdin: { resolveDir: new URL(".", import.meta.url).pathname, loader: "ts", contents: `
    import {DurableObject} from 'cloudflare:workers';
    export {BranchCoordinator} from './branch-coordinator.ts';
    export class WorkspaceContainer extends DurableObject {
      async branchEvent(event){const seen=await this.ctx.storage.get('seen')??[];seen.push(event);await this.ctx.storage.put('seen',seen);return true;}
      async seen(){return await this.ctx.storage.get('seen')??[];}
      async stopCheck(reason){const seen=await this.ctx.storage.get('seen')??[];seen.push({stopped:reason});await this.ctx.storage.put('seen',seen);}
    }
    export default{async fetch(request,env,ctx){
      const coordinator=ctx.exports.BranchCoordinator.getByName('repo\\nfeature');
      const watcher=ctx.exports.WorkspaceContainer.getByName('check');
      await coordinator.watch(ctx.exports.WorkspaceContainer.idFromName('check').toString());
      await coordinator.push('c1');
      await coordinator.start({id:'a',key:'k',step:'s',label:'l',run:'r1',commit:'c1',state:'running',countsFor:[]});
      await coordinator.start({id:'b',key:'k2',step:'s2',label:'l',run:'r2',container:ctx.exports.WorkspaceContainer.idFromName('check').toString(),commit:'c1',state:'running',countsFor:[]});
      await coordinator.update('a',{beat:1});
      await coordinator.update('a',{state:'passed',result:{exitCode:0,stdout:'ok',stderr:''}});
      await coordinator.ended('r2');
      await coordinator.unwatch(ctx.exports.WorkspaceContainer.idFromName('check').toString());
      await coordinator.push('c2');
      await new Promise(resolve=>setTimeout(resolve,200));
      return Response.json(await watcher.seen());}}
  ` }, bundle: true, write: false, format: "esm", target: "esnext", conditions: ["workerd", "import"], external: ["cloudflare:*", "node:*"] })
  const runtime = new Miniflare({ workers: [{ config: {
    name: "branch-coordinator-runtime", compatibilityDate: "2026-10-07", compatibilityFlags: ["nodejs_compat"],
    manifest: { mainModule: "index.js", modules: { "index.js": { type: "esm", contents: bundle.outputFiles[0].text } } },
    exports: { WorkspaceContainer: { type: "durable-object", storage: "sqlite" }, BranchCoordinator: { type: "durable-object", storage: "sqlite" } },
  } }] })
  try {
    const seen = await (await runtime.dispatchFetch("https://fixture.invalid")).json() as Array<any>
    // c1's head, a's finish (not its heartbeat), r2's abandoned attempt; nothing after unwatch.
    assert.deepEqual(seen.map(event => event.head ?? event.stopped ?? `${event.attempt.id}:${event.attempt.state}`), ["c1", "a:passed", "Run r2 ended", "b:failed"])
    assert.equal(seen[3].attempt.abandoned, "run r2 ended without its result")
  } finally { await runtime.dispose() }
})

// A watcher is a Durable Object: it can always be reached, so a failed delivery is transient. It is
// retried and the watcher kept (supersede-events.tla.ts waiterHearsTheFinish). Only a watcher that
// says it no longer listens is dropped.
test("BranchCoordinator retries a failed delivery and keeps the watcher; drops one that does not say it listens", { timeout: 60_000 }, async () => {
  const require = createRequire(import.meta.url)
  const plugin = realpathSync(new URL("../../../apps/effect-ci/node_modules/@cloudflare/vite-plugin", import.meta.url))
  const { build } = require(require.resolve("esbuild", { paths: [plugin] }))
  const { Miniflare } = require(require.resolve("miniflare", { paths: [plugin] }))
  const bundle = await build({ stdin: { resolveDir: new URL(".", import.meta.url).pathname, loader: "ts", contents: `
    import {DurableObject} from 'cloudflare:workers';
    export {BranchCoordinator} from './branch-coordinator.ts';
    export class WorkspaceContainer extends DurableObject {
      async branchEvent(event){
        const calls=(await this.ctx.storage.get('calls')??0)+1;await this.ctx.storage.put('calls',calls);
        if(calls===1)throw Error('transient');
        const seen=await this.ctx.storage.get('seen')??[];seen.push(event);await this.ctx.storage.put('seen',seen);
        const stopped=await this.ctx.storage.get('stopped');
        return stopped==='mute'?undefined:!stopped;
      }
      async stop(how){await this.ctx.storage.put('stopped',how??true);}
      async seen(){return await this.ctx.storage.get('seen')??[];}
    }
    export default{async fetch(request,env,ctx){
      const coordinator=ctx.exports.BranchCoordinator.getByName('repo\\nfeature');
      for(const name of['check','gone','mute'])await coordinator.watch(ctx.exports.WorkspaceContainer.idFromName(name).toString());
      await ctx.exports.WorkspaceContainer.getByName('gone').stop();
      await ctx.exports.WorkspaceContainer.getByName('mute').stop('mute');
      await coordinator.push('c1');
      await new Promise(resolve=>setTimeout(resolve,2500));
      await coordinator.push('c2');
      await new Promise(resolve=>setTimeout(resolve,500));
      const seen=async name=>(await ctx.exports.WorkspaceContainer.getByName(name).seen()).map(event=>event.head);
      return Response.json({check:await seen('check'),gone:await seen('gone'),mute:await seen('mute')});}}
  ` }, bundle: true, write: false, format: "esm", target: "esnext", conditions: ["workerd", "import"], external: ["cloudflare:*", "node:*"] })
  const runtime = new Miniflare({ workers: [{ config: {
    name: "branch-coordinator-retry", compatibilityDate: "2026-10-07", compatibilityFlags: ["nodejs_compat"],
    manifest: { mainModule: "index.js", modules: { "index.js": { type: "esm", contents: bundle.outputFiles[0].text } } },
    exports: { WorkspaceContainer: { type: "durable-object", storage: "sqlite" }, BranchCoordinator: { type: "durable-object", storage: "sqlite" } },
  } }] })
  try {
    const seen = await (await runtime.dispatchFetch("https://fixture.invalid")).json() as Record<string, Array<string>>
    // c1 failed once for each, then landed; c2 reaches the watcher that still listens, not the one
    // that said it stopped, nor one that didn't say it listens (no older Containers to keep).
    assert.deepEqual(seen, { check: ["c1", "c2"], gone: ["c1"], mute: ["c1"] })
  } finally { await runtime.dispose() }
})
