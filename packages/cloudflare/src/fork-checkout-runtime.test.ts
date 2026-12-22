import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";

// Checks that fan out from the run's checkout start their own Container from the
// run's image and check the commit out themselves; nothing is snapshotted or restored.
// A check that forks from a workspace an action changed still forks from a snapshot.
test("forks of the checkout check out for themselves; forks of a changed workspace restore a snapshot", { timeout: 60_000 }, async () => {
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
      import {standaloneProgram} from '../../../apps/effect-ci/src/standalone-program.ts';
      const workflow=(shape)=>{
        // The host's own program, planned with no Container, its checks on the real runner.
        if(shape==='host')return standaloneProgram('.',[],undefined,undefined,undefined,undefined,undefined,{containers:20,
          checkout:runCheckout('run','a'.repeat(40)),planInIsolate:async()=>({planned:{plan:{plan:{nodes:['left','right','third'].map(id=>({id,target:id,after:[],dependencies:[],secrets:[]})),next:{asked:['left','right','third'],passes:true,checks:['left','right','third'].map(id=>({id,after:[],runs:[id]}))}}}},reads:[],dirs:[],goals:[]})}).workflow;
        const checkout=CI.step('checkout',function*(){const source=yield* CI.Source;return yield* source.checkout()});
        const install=CI.step('install',function*(){const ws=yield* checkout;return yield* ws.exec('pnpm install --offline --frozen-lockfile')});
        return CI.workflow('fanout',function*(){
          for(const name of ['left','right','third'])
            yield* CI.step(name,shape==='install'
              ?function*(){const ws=yield* install;yield* ws.exec('pnpm test '+name)}
              :function*(){const ws=yield* checkout;yield* ws.exec('pnpm install --offline --frozen-lockfile && pnpm test '+name)});
        });
      };
      export default{async fetch(request){const input=await request.json();
        const events=[];let serial=0;
        const stubs=new Map();
        const stub=(name)=>{
          if(stubs.has(name))return stubs.get(name);
          const state={live:undefined,claim:undefined,fork:undefined};
          const s={
            checkout:async()=>{events.push(name+' checkout');},
            claimLineage:async(stepId,id)=>{if(input.shape==='host')events.push(name+' claim');if(state.claim)return state.claim===stepId;if(state.live!==id)return false;state.claim=stepId;return true;},
            commitLive:async(n)=>{const id='live:'+(++serial);state.live=id;state.claim=undefined;events.push(name+' commitLive '+n);return{id,name:n,size:0};},
            checkpoint:async(n)=>{events.push(name+' snapshot '+n);const id='snap-'+(++serial);state.live=id;state.claim=undefined;return{id,name:n,size:1};},
            realizeLive:async(id)=>{events.push(name+' snapshot '+id);return{id:'snap-'+(++serial),size:1};},
            hasForkCheckout:async(id)=>state.fork===id,
            checkoutFork:async(id)=>{state.fork=id;events.push(name+' checkout (fork)');},
            exists:async()=>true,readFile:async()=>undefined,
            execute:async(command,cwd,stepId,revision)=>{
              // A Container already at this revision runs in place; any other restores it.
              if(revision&&!revision.id.startsWith('live:')&&state.live!==revision.id){state.live=revision.id;events.push(name+' restore '+revision.id);}
              events.push(name+' run '+command);return{exitCode:0,stdout:'',stderr:''};},
          };
          stubs.set(name,s);return s;
        };
        const binding={getByName:stub};
        const step={do:async(name,a,b)=>(typeof a==='function'?a:b)({attempt:1})};
        const runner=makeRunner({binding,workspaceId:'run',repository:'https://example.invalid/acme.git',revision:'a'.repeat(40),
          step,container:{image:input.image??'registry.cloudflare.com/acme/ci@sha256:'+'a'.repeat(64)},...(input.snapshots?{workspaceSnapshots:input.snapshots}:{})});
        const definition=workflow(input.shape);
        const event={type:'workflow_dispatch',payload:{},revision:'a'.repeat(40),source:{kind:'git',repository:'https://example.invalid/acme.git',revision:'a'.repeat(40)}};
        // As a runner Worker does: plan the fan-out, then run.
        const {plan}=await Effect.runPromise(CI.run(definition,{mode:'plan',output:'silent',ci:true,env:'cloudflare',event,source:{checkout:Effect.succeed(CI.Workspace.local('/plan'))}}));
        const {workspaceFanout}=await import('./workspace-fanout.ts');
        runner.planned([...workspaceFanout(plan)]);
        await Effect.runPromise(CI.run(definition,{ci:true,env:'cloudflare',event,output:'silent',source:runner.source,
          executor:runner.executor,actionExecutor:runner.actionExecutor,workspaceFileSystem:runner.fileSystem,workspacePersistence:runner.persistence}));
        return Response.json(events);
      }};`,
    },
    bundle: true, write: false, format: "esm", target: "esnext",
    conditions: ["workerd", "import"], external: ["cloudflare:*", "node:*"],
  });
  const runtime = new Miniflare({ workers: [{ config: {
    name: "fork-checkout-test", compatibilityDate: "2026-10-07", compatibilityFlags: ["nodejs_compat"],
    manifest: { mainModule: "index.js", modules: { "index.js": { type: "esm", contents: bundle.outputFiles[0].text } } },
  } }] });
  const call = async (input: unknown): Promise<string[]> => {
    const response = await runtime.dispatchFetch("https://fixture.invalid", { method: "POST", body: JSON.stringify(input) });
    const body = await response.text();
    assert.equal(response.status, 200, body);
    return JSON.parse(body);
  };
  try {
    // Each check installs from the image's store after its own checkout. One check
    // continues in the run's Container; the other two start fresh and check out.
    const image = await call({ shape: "checkout" });
    assert.deepEqual(image.filter(e => /snapshot|restore/.test(e)), [], JSON.stringify(image));
    assert.equal(image.filter(e => e.endsWith("checkout (fork)")).length, 2, JSON.stringify(image));
    assert.equal(image.filter(e => / run pnpm install --offline --frozen-lockfile && pnpm test /.test(e)).length, 3);
    for (const fork of image.filter(e => e.endsWith("checkout (fork)")).map(e => e.split(" ")[0]!))
      assert.ok(image.indexOf(`${fork} checkout (fork)`) < image.findIndex(e => e.startsWith(`${fork} run `)), JSON.stringify(image));

    // A run whose plan needed no Container has no checkout of its own: every check starts a
    // Container and checks out, and the run's own Container is never even asked.
    const host = await call({ shape: "host" });
    assert.deepEqual(host.filter(e => e.startsWith("run ")), [], JSON.stringify(host));
    assert.equal(host.filter(e => e.endsWith("checkout (fork)")).length, 3, JSON.stringify(host));
    assert.equal(host.filter(e => / run # effect-ci run (left|right|third)/.test(e)).length, 3, JSON.stringify(host));
    assert.deepEqual(host.filter(e => /snapshot|restore|commitLive|claim/.test(e)), [], JSON.stringify(host));

    // A shared install changes the workspace: forks of it still restore its snapshot.
    const install = await call({ shape: "install" });
    assert.ok(install.some(e => e === "run snapshot install-workspace"), JSON.stringify(install));
    assert.equal(install.filter(e => / restore snap-/.test(e)).length, 2, JSON.stringify(install));
    assert.ok(!install.some(e => e.endsWith("checkout (fork)")), JSON.stringify(install));

    // The durability opt-in snapshots every action, the checkout too.
    const durable = await call({ shape: "checkout", snapshots: "every-action" });
    assert.ok(durable.includes("run snapshot checkout-workspace"), JSON.stringify(durable));
    assert.ok(!durable.some(e => e.endsWith("checkout (fork)")), JSON.stringify(durable));
  } finally {
    await runtime.dispose();
  }
});
