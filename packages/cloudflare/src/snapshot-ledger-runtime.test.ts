// TRIM-CRON: the snapshot ledger wakes only for a due snapshot. An idle host (no snapshots)
// never wakes, and a sweep deletes only the ledger's due ids: no cron, no account-wide listing.
import assert from "node:assert/strict"
import { realpathSync } from "node:fs"
import { createRequire } from "node:module"
import test from "node:test"

test("the snapshot ledger arms an alarm only for its next due snapshot, and sweeps only due ids", { timeout: 30_000 }, async () => {
  const require = createRequire(import.meta.url)
  const plugin = realpathSync(new URL("../../../apps/effect-ci/node_modules/@cloudflare/vite-plugin", import.meta.url))
  const { build } = require(require.resolve("esbuild", { paths: [plugin] }))
  const { Miniflare } = require(require.resolve("miniflare", { paths: [plugin] }))
  const bundle = await build({
    stdin: { resolveDir: new URL(".", import.meta.url).pathname, loader: "ts", contents: `
      import {WorkspaceContainer} from './index.ts';
      export default {async fetch(request){
        const {canDelete,refuse}=await request.json();
        const data=new Map();let alarm=null;const deleted=[];
        const storage={
          get:async key=>data.get(key),
          put:async (key,value)=>{if(typeof key==='string')data.set(key,value);else for(const [k,v] of Object.entries(key))data.set(k,v)},
          delete:async keys=>{for(const key of [keys].flat())data.delete(key)},
          list:async ({prefix})=>new Map([...data].filter(([key])=>key.startsWith(prefix))),
          getAlarm:async()=>alarm,setAlarm:async at=>{alarm=at},deleteAlarm:async()=>{alarm=null},
        };
        class Host extends WorkspaceContainer{}
        Host.deleteSnapshots=async(_environment,ids)=>{if(!canDelete)return undefined;deleted.push(...ids);return ids.filter(id=>id!==refuse)};
        const ledger=Object.assign(Object.create(Host.prototype),{ctx:{storage},env:{},launching:new Set(),resumed:Promise.resolve()});
        const log=[];const at=()=>alarm===null?null:Math.round((alarm-Date.now())/60000);
        await ledger.alarm();log.push(['idle',at()]);
        await ledger.recordSnapshot('a',{slot:'s'});log.push(['recorded',at()]);
        await ledger.recordSnapshot('b',{slot:'s'});log.push(['replaced',at()]);
        alarm=null;await ledger.alarm();log.push(['swept',at(),[...deleted],[...data.keys()].filter(k=>k.startsWith('snapshot:'))]);
        await ledger.forgetSnapshots(['b']);alarm=null;await ledger.alarm();log.push(['empty',at()]);
        await ledger.recordSnapshot('main1',{slot:'provisioned:demo',keepMs:Infinity});log.push(['main kept',at()]);
        await ledger.recordSnapshot('main2',{slot:'provisioned:demo',keepMs:Infinity});log.push(['main replaced',at()]);
        alarm=null;deleted.length=0;await ledger.alarm();log.push(['main swept',at(),[...deleted],[...data.keys()].filter(k=>k.startsWith('snapshot:'))]);
        // What a host kept before it stopped saving installed workspaces.
        for(const repo of ['one','two'])await ledger.recordSnapshot('installed-'+repo,{slot:'installed:'+repo,keepMs:Infinity});
        await ledger.retireSlots('installed:');log.push(['retired',at()]);
        alarm=null;deleted.length=0;await ledger.alarm();log.push(['retired swept',at(),[...deleted],[...data.keys()]]);
        await ledger.retireSlots('installed:');log.push(['nothing to retire',at()]);
        return Response.json(log);
      }};` },
    bundle: true, write: false, format: "esm", target: "esnext",
    conditions: ["workerd", "import"], external: ["cloudflare:*", "node:*"],
  })
  const runtime = new Miniflare({ workers: [{ config: {
    name: "snapshot-ledger-test", compatibilityDate: "2026-10-07", compatibilityFlags: ["nodejs_compat"],
    manifest: { mainModule: "index.js", modules: { "index.js": { type: "esm", contents: bundle.outputFiles[0].text } } },
  } }] })
  const call = async (input: unknown) => {
    const response = await runtime.dispatchFetch("https://fixture.invalid", { method: "POST", body: JSON.stringify(input) })
    const text = await response.text()
    assert.equal(response.status, 200, text)
    return JSON.parse(text)
  }
  try {
    const day = 24 * 60
    assert.deepEqual(await call({ canDelete: true }), [
      ["idle", null], // nothing recorded: no alarm
      ["recorded", day], // its keep time
      ["replaced", 1], // `a` is due now: batched a minute out
      ["swept", day, ["a"], ["snapshot:b"]], // only the due id; next wake is `b`'s
      ["empty", null], // nothing left: no alarm
      ["main kept", null], // main's latest is kept until replaced: nothing to wake for
      ["main replaced", 1], // main's previous one is due now
      ["main swept", null, ["main1"], ["snapshot:main2"]], // main's latest stays, with no alarm
      ["retired", 1], // every installed workspace is due now
      ["retired swept", null, ["installed-one", "installed-two"], ["slot:s", "slot:provisioned:demo", "snapshot:main2"]],
      ["nothing to retire", null],
    ])
    // Storage refused `a` (409): kept, and retried in 10 minutes, not every minute.
    const refused = await call({ canDelete: true, refuse: "a" })
    assert.deepEqual(refused[3], ["swept", 10, ["a"], ["snapshot:a", "snapshot:b"]])
    // A host that can't delete never arms the ledger again.
    const cannot = await call({ canDelete: false })
    assert.deepEqual(cannot[3], ["swept", null, [], ["snapshot:a", "snapshot:b"]])
  } finally {
    await runtime.dispose()
  }
})
