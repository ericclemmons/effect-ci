import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import * as CI from "@effect-ci/ci";
import * as CIInternal from "@effect-ci/ci/internal";

test("a step's memory is clamped to 1–12 GiB, and anything but \"<n> GiB\" is refused", () => {
  assert.equal(CIInternal.memoryMib(undefined), undefined);
  assert.equal(CIInternal.memoryMib("6 GiB"), 6144);
  assert.equal(CIInternal.memoryMib("1.5 GiB"), 1536);
  assert.equal(CIInternal.memoryMib("0.25 GiB"), 1024);
  assert.equal(CIInternal.memoryMib("64 GiB"), 12288);
  assert.throws(() => CIInternal.memoryMib("6GB" as never), /memory must look like "4 GiB"/);
  assert.throws(() => CI.step("odd", function* () {}, { memory: "lots" as never }), /CI step odd memory must look like/);
});

// A host bills a Container's memory whether it uses it or not (COST-1): each step's own Container
// gets the run's size, with the memory that step asks for. A step that asks for none keeps the run's.
test("each step's Container starts with the memory its step asks for, the run's size otherwise", { timeout: 60_000 }, async () => {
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
      import {makeRunner} from './index.ts';
      const checkout=CI.step('checkout',function*(){const source=yield* CI.Source;return yield* source.checkout()});
      const definition=CI.workflow('sizes',function*(){
        yield* CI.step('lint',function*(){const ws=yield* checkout;yield* ws.exec('lint')});
        yield* CI.step('test',function*(){const ws=yield* checkout;yield* ws.exec('test')},{memory:'6 GiB'});
        yield* CI.step('oom',function*(){const ws=yield* checkout;yield* ws.exec('oom')});
      });
      export default{async fetch(){
        const sizes=[];let failure;
        const record=(name,args)=>{const options=args.find(arg=>arg&&typeof arg==='object'&&'instance' in arg);
          sizes.push(name+' '+(options?JSON.stringify(options.instance):'NONE '+JSON.stringify(args).slice(0,300)));};
        const stub=(name)=>({
          checkout:async()=>{},hasForkCheckout:async()=>false,exists:async()=>true,claimLineage:async()=>false,
          commitLive:async(n)=>({id:'live:'+name+n,name:n,size:0}),
          checkpoint:async(n)=>({id:'snap-'+name+n,name:n,size:1}),realizeLive:async(id)=>({id:'snap-'+id,size:1}),
          checkoutFork:async(...args)=>{record(name,args);},startFork:async(id,repo,rev,options)=>{record(name,[id,repo,rev,undefined,options]);},
          execute:async(command,...args)=>{record(name,args);
            return command==='oom'?{exitCode:137,stdout:'',stderr:'Killed',outOfMemory:true}:{exitCode:0,stdout:'',stderr:''};},
        });
        const stubs=new Map();
        const binding={getByName:name=>{if(!stubs.has(name))stubs.set(name,stub(name));return stubs.get(name);}};
        const step={do:async(name,a,b)=>(typeof a==='function'?a:b)({attempt:1})};
        const runner=makeRunner({binding,workspaceId:'run',repository:'https://example.invalid/acme.git',revision:'a'.repeat(40),
          step,container:{image:'registry.cloudflare.com/acme/ci@sha256:'+'a'.repeat(64),instance:{vcpu:4,memoryMib:4096,diskMb:10000}}});
        const event={type:'workflow_dispatch',payload:{},revision:'a'.repeat(40),source:{kind:'git',repository:'https://example.invalid/acme.git',revision:'a'.repeat(40)}};
        const {plan}=await Effect.runPromise(CI.run(definition,{mode:'plan',output:'silent',ci:true,env:'cloudflare',event,source:{checkout:Effect.succeed(CI.Workspace.local('/plan'))}}));
        const {workspaceFanout}=await import('./workspace-fanout.ts');
        runner.planned([...workspaceFanout(plan)]);
        try{await Effect.runPromise(CI.run(definition,{ci:true,env:'cloudflare',event,output:'silent',source:runner.source,
          executor:runner.executor,actionExecutor:runner.actionExecutor,workspaceFileSystem:runner.fileSystem,workspacePersistence:runner.persistence}));}
        catch(error){failure=String(error?.message??error)+' '+JSON.stringify(error);}
        return Response.json({sizes,failure});
      }};`,
    },
    bundle: true, write: false, format: "esm", target: "esnext",
    conditions: ["workerd", "import"], external: ["cloudflare:*", "node:*"],
  });
  const runtime = new Miniflare({ workers: [{ config: {
    name: "step-memory-test", compatibilityDate: "2026-10-07", compatibilityFlags: ["nodejs_compat"],
    manifest: { mainModule: "index.js", modules: { "index.js": { type: "esm", contents: bundle.outputFiles[0].text } } },
  } }] });
  try {
    const response = await runtime.dispatchFetch("https://fixture.invalid", { method: "POST" });
    const body = await response.text();
    assert.equal(response.status, 200, body);
    const { sizes, failure } = JSON.parse(body) as { sizes: string[]; failure?: string };
    const sized = (memoryMib: number) => JSON.stringify({ vcpu: 4, memoryMib, diskMb: 10000 });
    const test = sizes.filter(size => size.endsWith(sized(6144)));
    assert.ok(test.length > 0, `test's Container has 6 GiB: ${JSON.stringify(sizes)} ${failure}`);
    assert.ok(test.every(size => size.includes("step=test") || size.startsWith("run ")), JSON.stringify(sizes));
    assert.ok(sizes.filter(size => !size.endsWith(sized(6144))).every(size => size.endsWith(sized(4096))), JSON.stringify(sizes));
    // Killed (137): no silent retry; the failure says how to give the step more memory.
    assert.match(failure ?? "", /4 GiB\) ran out of memory\. Set `memory` on the step: CI\.step\(\\?"oom\\?", …, \{ memory: \\?"8 GiB\\?" \}\)/s);
  } finally {
    await runtime.dispose();
  }
});
