import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";

// COST-GUARD: a host caps the Containers all its runs use at once. A step past the cap asks once,
// then waits on its run's event for a slot before its Container starts: no poll, no failure.
test("a step past the host's Container cap waits for its slot before its Container starts", { timeout: 60_000 }, async () => {
  const require = createRequire(import.meta.url);
  const plugin = realpathSync(new URL("../../../apps/effect-ci/node_modules/@cloudflare/vite-plugin", import.meta.url));
  const { build } = require(require.resolve("esbuild", { paths: [plugin] }));
  const { Miniflare } = require(require.resolve("miniflare", { paths: [plugin] }));
  const bundle = await build({
    stdin: {
      resolveDir: new URL(".", import.meta.url).pathname,
      loader: "ts",
      contents: `
      import * as CI from '@effect-ci/ci';
      import * as Effect from 'effect/Effect';
      import {makeRunner,runCheckout} from './index.ts';
      const checkout=Effect.succeed(runCheckout('run','a'.repeat(40)));
      const definition=CI.workflow('slots',function*(){
        yield* CI.step('lint',function*(){const ws=yield* checkout;yield* ws.exec('lint')});
        yield* CI.step('test',function*(){const ws=yield* checkout;yield* ws.readFile('package.json');yield* ws.exec('install');yield* ws.exec('test')});
      });
      export default{async fetch(request){
        const log=[],names=[],{started}=await request.json();
        const stub=(name)=>({
          checkout:async()=>{},hasForkCheckout:async()=>false,exists:async()=>true,claimLineage:async()=>false,
          commitLive:async(n)=>({id:'live:'+name+n,name:n,size:0}),
          checkpoint:async(n)=>({id:'snap-'+name+n,name:n,size:1}),realizeLive:async(id)=>({id:'snap-'+id,size:1}),
          checkoutFork:async()=>{},startFork:async()=>{log.push('start '+name.split('step=')[1]);},readFile:async()=>'{}',
          checkSupersede:async()=>undefined,
          launchCheck:async(launch)=>{log.push('launch '+launch.stepId+' '+launch.command);},
        });
        const stubs=new Map();
        const binding={getByName:name=>{if(!stubs.has(name))stubs.set(name,stub(name));return stubs.get(name);}};
        const step={
          do:async(name,a,b)=>{names.push(name);return name===started?undefined:(typeof a==='function'?a:b)({attempt:1});},
          waitForEvent:async(name,{type})=>{
            if(type.startsWith('slot-')){log.push('wait '+type);return {payload:{}};}
            return {payload:{exitCode:0,stdout:'',stderr:''}};
          },
        };
        const runner=makeRunner({binding,workspaceId:'run',repository:'https://example.invalid/acme.git',revision:'a'.repeat(40),
          step,checkEvents:{instanceId:'run'},
          containerSlots:{acquire:async(stepId)=>{log.push('acquire '+stepId);return stepId!=='test';},eventType:stepId=>'slot-'+stepId},
          container:{image:'registry.cloudflare.com/acme/ci@sha256:'+'a'.repeat(64)}});
        const event={type:'workflow_dispatch',payload:{},revision:'a'.repeat(40),source:{kind:'git',repository:'https://example.invalid/acme.git',revision:'a'.repeat(40)}};
        const {plan}=await Effect.runPromise(CI.run(definition,{mode:'plan',output:'silent',ci:true,env:'cloudflare',event,source:{checkout:Effect.succeed(CI.Workspace.local('/plan'))}}));
        const {workspaceFanout}=await import('./workspace-fanout.ts');
        runner.planned([...workspaceFanout(plan)]);
        let failure;
        try{await Effect.runPromise(CI.run(definition,{ci:true,env:'cloudflare',event,output:'silent',source:runner.source,
          executor:runner.executor,actionExecutor:runner.actionExecutor,workspaceFileSystem:runner.fileSystem,workspacePersistence:runner.persistence}));}
        catch(error){failure=String(error?.message??error);}
        return Response.json({log,failure,names});
      }};`,
    },
    bundle: true, write: false, format: "esm", target: "esnext",
    conditions: ["workerd", "import"], external: ["cloudflare:*", "node:*"],
  });
  const runtime = new Miniflare({ workers: [{ config: {
    name: "container-slots-test", compatibilityDate: "2026-10-07", compatibilityFlags: ["nodejs_compat"],
    manifest: { mainModule: "index.js", modules: { "index.js": { type: "esm", contents: bundle.outputFiles[0].text } } },
  } }] });
  try {
    const run = async (started?: string) => {
      const response = await runtime.dispatchFetch("https://fixture.invalid", { method: "POST", body: JSON.stringify({ started }) });
      const body = await response.text();
      assert.equal(response.status, 200, body);
      const { log, failure, names } = JSON.parse(body) as { log: string[]; failure?: string; names: string[] };
      assert.equal(failure, undefined, `${failure}\n${log.join("\n")}`);
      return { log, starts: names.filter(name => /^(slot|start):/.test(name)).sort() };
    };
    const { log, starts } = await run();
    const of = (stepId: string) => log.filter(entry => entry.split(" ")[1] === stepId || entry === `wait slot-${stepId}`);
    // test: refused, so it waits for its slot before its Container starts (its first operation is a
    // file read), then launches both its commands; it asks only once.
    assert.deepEqual(of("test"), ["acquire test", "wait slot-test", "start test", "launch test install", "launch test test"], log.join("\n"));
    // lint: granted at once, never waits.
    assert.deepEqual(of("lint"), ["acquire lint", "start lint", "launch lint lint"], log.join("\n"));
    // The slot and the start are one step of the run; one that had to wait starts in a second.
    assert.deepEqual(starts, ['start:"lint"', 'start:"test"', 'start:"test"']);
    // A run that an older host began has its start step already, with nothing in it: it goes on, and waits for no slot.
    assert.deepEqual((await run('start:"test"')).log.filter(entry => entry.includes("test")), ["launch test install", "launch test test"]);
  } finally {
    await runtime.dispose();
  }
});
