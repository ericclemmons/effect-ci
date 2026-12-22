import assert from "node:assert/strict"
import { realpathSync } from "node:fs"
import { createRequire } from "node:module"
import test from "node:test"

test("container commands isolate bound secrets and distinguish RPC failure from a process exit", { timeout: 30_000 }, async () => {
  const require = createRequire(import.meta.url)
  const plugin = realpathSync(new URL("../../../apps/effect-ci/node_modules/@cloudflare/vite-plugin", import.meta.url))
  const { build } = require(require.resolve("esbuild", { paths: [plugin] }))
  const { Miniflare } = require(require.resolve("miniflare", { paths: [plugin] }))
  const bundle = await build({
    stdin: { resolveDir: new URL(".", import.meta.url).pathname, loader: "ts", contents: `
      import * as Effect from 'effect/Effect';
      import * as Exit from 'effect/Exit';
      import * as Cause from 'effect/Cause';
      import * as CI from '@effect-ci/ci';
      import * as Redacted from 'effect/Redacted';
      import * as Config from 'effect/Config';
      import {makeRunner,WorkspaceContainer} from './index.ts';
      export default {async fetch(request){
        const input=await request.json();let calls=0;
        const checkpoints=[],records=new Map(),pending=[];
        const runner=makeRunner({workspaceId:'fixture',repository:'https://github.com/acme/project.git',revision:'a'.repeat(40),
          durableCommands:input.durable,
          binding:{getByName(){
            if(input.mode==='env')return Object.assign(Object.create(WorkspaceContainer.prototype),{
              ctx:{storage:{get:key=>records.get(key),put:(key,value)=>records.set(key,value)},
                blockConcurrencyWhile:body=>body(),waitUntil:promise=>pending.push(promise)},
              supportsRecordedCommand:()=>true,
              materialize:async()=>{},markMutation:async()=>{},configureOutbound:async()=>{},processEnvironment:async()=>({}),
              container:()=>({exec:async(_,options)=>({output:async()=>{
                if(!options)return {exitCode:0};
                calls++;
                const key=options.env.DEMO_KEY;
                const bytes=new TextEncoder().encode(key??'absent');
                return {exitCode:0,stdout:bytes,stderr:bytes};
              }})})
            });
            return {execute:async()=>{calls++;
            if(input.mode==='exit')return {exitCode:7,stdout:'test context',stderr:'assertion failed'};
            throw Error('private-provider-cause TOKEN=must-not-leak');
          }};}},
          step:{do:async(name,config,body)=>{try{
            const result=await body({attempt:1});
            await Promise.all(pending);
            checkpoints.push({name,sensitive:config.sensitive,result});
            return result;
          }catch(error){if(input.serialized)throw Error(error.message);throw error;}}}});
        if(input.mode==='env'){
          const streams=[];
          const workflow=CI.workflow('host',function*(){
            const w=CI.Workspace.remote('fixture','/workspace');
            yield* CI.step('test',function*(){yield* w.exec('node check.mjs').pipe(CI.env({DEMO_KEY:Config.Redacted('DEMO_KEY')}))});
            yield* CI.step('other',function*(){yield* w.exec('node check.mjs')});
          });
          const cache=new Map();let hits=0;
          for(let i=0;i<2;i++)await CI.runPromise(workflow,{executor:runner.executor,workspacePersistence:runner.persistence,output:'silent',
            checkCache:{
              lookup:req=>Effect.sync(()=>{if(!cache.has(JSON.stringify(req)))return false;hits++;return true}),
              record:(req,result)=>Effect.sync(()=>{cache.set(JSON.stringify(req),result)})
            },
            secrets:{allowEnv:['DEMO_KEY'],resolve:()=>Effect.succeed(Redacted.make('z!Q'))},
            onEvent:event=>{if(event.type==='step.output')streams.push(event.text)}});
          const safe=!JSON.stringify([checkpoints,...cache,...records]).includes('z!Q');
          return Response.json({calls,hits,streams,safe,sensitive:checkpoints.filter(c=>c.sensitive==='output').length,
            cached:[...cache].filter(([key])=>JSON.parse(key).stepId==='test').map(([,r])=>[r.stdout,r.stderr])});
        }
        const execute=()=>runner.executor.execute({command:'node --test',stepId:'test',
          workspace:CI.Workspace.remote('fixture','/workspace'),options:{},onOutput:()=>{}});
        const operation=input.action?runner.actionExecutor.execute({stepId:'test',options:{},
          run:()=>execute().pipe(Effect.map(value=>({value,commands:[]})))}):execute();
        const exit=await Effect.runPromiseExit(operation);
        const error=Exit.isFailure(exit)?Cause.squash(exit.cause):undefined;
        return Response.json({calls,name:error?.name,tag:error?._tag,message:error?.message,
          stage:error?.stage,processExitCode:error?.processExitCode,effects:error?.effects,exitCode:error?.exitCode,output:error?.output});
      }};` },
    bundle: true, write: false, format: "esm", target: "esnext",
    conditions: ["workerd", "import"], external: ["cloudflare:*", "node:*"],
  })
  const runtime = new Miniflare({ workers: [{ config: {
    name: "command-outcome-test", compatibilityDate: "2026-10-07", compatibilityFlags: ["nodejs_compat"],
    manifest: { mainModule: "index.js", modules: { "index.js": { type: "esm", contents: bundle.outputFiles[0].text } } },
  } }] })
  const call = async (input: unknown) => {
    const response = await runtime.dispatchFetch("https://fixture.invalid", { method: "POST", body: JSON.stringify(input) })
    const text = await response.text()
    assert.equal(response.status, 200, text)
    return JSON.parse(text)
  }
  try {
    for (const durable of [false, true]) {
      const bound = await call({ mode: "env", durable })
      assert.equal(bound.hits, 2, "every step is reused, the secret-bound one and the other")
      assert.equal(bound.sensitive, durable ? 2 : 1)
      assert.ok(bound.safe)
      // The secret-bound step's recorded output is redacted; the other step binds no secret.
      assert.deepEqual(bound.cached, [["[REDACTED]", "[REDACTED]"]])
      // The second run reuses both steps, so only the first run streams output.
      assert.deepEqual(bound.streams, ["[REDACTED]", "[REDACTED]", "absent", "absent"])
    }
    for (const serialized of [false, true]) {
      const failure = await call({ serialized })
      assert.equal(failure.calls, 1, "unknown outcomes must not replay the command")
      assert.equal(failure.tag, "CommandExecutionError")
      assert.equal(failure.stage, "container-execution")
      assert.equal(failure.processExitCode, null)
      assert.equal(failure.effects, "unknown")
      assert.equal("exitCode" in failure, false)
      assert.equal("output" in failure, false)
      assert.ok(!JSON.stringify(failure).includes("must-not-leak"))
      assert.match(failure.message, /process exit unknown/)
    }
    const observed = await call({ mode: "exit" })
    assert.equal(observed.tag, "CommandError")
    assert.equal(observed.exitCode, 7)
    assert.equal(observed.output.stderr, "assertion failed")
    assert.equal(observed.calls, 1)
    for (const serialized of [false, true]) {
      const action = await call({ action: true, serialized })
      assert.equal(action.calls, 1)
      assert.match(action.message, /stage=container-execution; process exit unknown/)
      assert.equal("exitCode" in action, false)
      assert.ok(!JSON.stringify(action).includes("must-not-leak"))
    }
  } finally { await runtime.dispose() }
})
