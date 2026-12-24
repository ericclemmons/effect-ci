import assert from "node:assert/strict"
import { realpathSync } from "node:fs"
import { createRequire } from "node:module"
import test from "node:test"

// A launched command runs in its Durable Object, which sends the result to the run: the Workflow
// waits on an event (status "waiting", no RPC held, no polling) and gets the command's outcome.
test("event-driven checks: the Workflow waits on an event the Durable Object sends", { timeout: 60_000 }, async () => {
  const require = createRequire(import.meta.url)
  const plugin = realpathSync(new URL("../../../apps/effect-ci/node_modules/@cloudflare/vite-plugin", import.meta.url))
  const { build } = require(require.resolve("esbuild", { paths: [plugin] }))
  const { Miniflare } = require(require.resolve("miniflare", { paths: [plugin] }))
  const bundle = await build({ stdin: { resolveDir: new URL(".", import.meta.url).pathname, loader: "ts", contents: `
    import {DurableObject,WorkflowEntrypoint} from 'cloudflare:workers';
    import * as Effect from 'effect/Effect';
    import * as CI from '@effect-ci/ci';
    import {makeRunner,WorkspaceContainer as Real} from './index.ts';
    import {SpanLog} from './spans.ts';
    import {checkFailure} from '../../../apps/effect-ci/src/check-failure.ts';
    // The real launchCheck, over a simulated process: the Workflow, RPCs, events and SQLite are real.
    export class WorkspaceContainer extends DurableObject {
      launching=new Set();spans=new SpanLog();launchHeartbeat=60000;
      alarm(){return Real.prototype.alarm.call(this);}
      async runOver(){return false;}
      launchCheck(...args){return Real.prototype.launchCheck.apply(this,args);}
      reportLaunch(...args){return Real.prototype.reportLaunch.apply(this,args);}
      async checkSupersede(){return undefined;}
      async notifyRun(instance,type,payload){await(await this.ctx.exports.Native.get(instance)).sendEvent({type,payload});}
      async execute(command){await this.checkCapture?.begins();
        const launches=(await this.ctx.storage.get('launches')??0)+1;await this.ctx.storage.put('launches',launches);
        await new Promise(resolve=>setTimeout(resolve,1500));
        if(command==='lost'||command==='gone')throw Error('Container exited');
        if(command==='vitest')return {exitCode:1,stdout:'✓ src/a.test.ts (9 tests) 4ms\\n'.repeat(60000)+' Tests  1 failed | 540000 passed\\n',
          stderr:' FAIL  src/cart.test.ts > adds the tax\\nAssertionError: expected 2 to be 3\\n'+'Warning: not wrapped in act\\n'.repeat(3000)};
        if(command==='killed')return {exitCode:1,stdout:'',stderr:'Error [CI_COMMAND_FAILED]: Command failed (137): vitest run\\n',outOfMemory:true};
        return {exitCode:command==='nonzero'?7:0,stdout:'x'.repeat(command==='loud'?600000:3)+'end',stderr:command==='nonzero'?'original failure':''};
      }
      async interrupt(){await this.ctx.storage.put('interrupted',true);}
      async inspect(){return Object.fromEntries(await this.ctx.storage.list());}
    }
    export class Native extends WorkflowEntrypoint {
      async run(event,step){const runner=makeRunner({workspaceId:event.instanceId,repository:'https://github.com/acme/project',revision:'a'.repeat(40),
        binding:this.ctx.exports.WorkspaceContainer,step,cache:false,checkEvents:{instanceId:event.instanceId}});
        const result=await Effect.runPromise(runner.executor.execute({command:event.payload.mode,commandIndex:0,stepId:'test',options:{timeout:['lost','gone'].includes(event.payload.mode)?'30 seconds':'1 minute'},
          workspace:CI.Workspace.remote(event.instanceId,'/workspace'),onOutput(){}})).catch(error=>{
            if(['vitest','killed','gone'].includes(event.payload.mode))return checkFailure(error);throw error;});
        if(result.lines)return result;
        return {exitCode:result.exitCode,length:result.stdout.length,end:result.stdout.slice(-3)};}
    }
    export default{async fetch(request,env,ctx){const p=await request.json();
      if(p.op==='start'){await ctx.exports.Native.create({id:p.mode,params:{mode:p.mode}});return Response.json({ok:true});}
      if(p.op==='status')return Response.json(await(await ctx.exports.Native.get(p.mode)).status());
      return Response.json(await ctx.exports.WorkspaceContainer.getByName(p.mode).inspect());}}
  ` }, bundle: true, write: false, format: "esm", target: "esnext", conditions: ["workerd", "import"], external: ["cloudflare:*", "node:*"] })
  const runtime = new Miniflare({ workers: [{ config: {
    name: "check-events-runtime", compatibilityDate: "2026-10-07", compatibilityFlags: ["nodejs_compat"],
    manifest: { mainModule: "index.js", modules: { "index.js": { type: "esm", contents: bundle.outputFiles[0].text } } },
    exports: { WorkspaceContainer: { type: "durable-object", storage: "sqlite" }, Native: { type: "workflow", name: "check-events" } },
  } }] })
  const call = async (op: string, mode: string): Promise<any> => (await runtime.dispatchFetch("https://fixture.invalid", {
    method: "POST", body: JSON.stringify({ op, mode }),
  })).json()
  try {
    for (const mode of ["ok", "loud", "nonzero", "lost", "vitest", "killed", "gone"]) {
      await call("start", mode)
      let status: any, waited = false
      for (let poll = 0; poll < 3000; poll++) {
        status = await call("status", mode)
        // Both launch steps done (id, launch) while the run has no output yet: it sits in waitForEvent.
        // (Deployed Workflows report this as "waiting"; local ones as "running".)
        if (status.status === "waiting" || (status.status === "running" && status.__LOCAL_DEV_STEP_OUTPUTS?.length === 2)) waited = true
        if (["complete", "errored"].includes(status.status)) break
        await new Promise(resolve => setTimeout(resolve, 10))
      }
      assert.ok(waited, `${mode}: the Workflow waited on the event`)
      if (mode === "ok") assert.deepEqual(status.output, { exitCode: 0, length: 6, end: "end" })
      else if (mode === "loud") {
        // An event carries at most 1 MiB: each stream keeps its last 256 KiB.
        assert.equal(status.status, "complete", JSON.stringify(status))
        assert.equal(status.output.end, "end")
        assert.ok(status.output.length < 300_000, String(status.output.length))
      } else if (mode === "vitest" || mode === "killed" || mode === "gone") {
        // What the push shows of it, from the real error the event became.
        const { exitCode, lines } = status.output as { exitCode?: number; lines: string[] }
        assert.equal(exitCode, { vitest: 1, killed: 137, gone: undefined }[mode], JSON.stringify(status))
        const said = lines.join("\n")
        if (mode === "vitest") for (const part of ["FAIL  src/cart.test.ts > adds the tax", "AssertionError: expected 2 to be 3", "Tests  1 failed | 540000 passed"]) assert.ok(said.includes(part), said)
        else if (mode === "killed") assert.match(said, /The step's Container \(\d+ GiB\) ran out of memory\. Give step .*memory: /)
        else assert.ok(lines.length === 1 && lines[0]!.length > 20 && !said.includes("gone"), said)
        assert.ok(lines.length <= 60 && !said.includes("✓"), said)
      } else {
        assert.equal(status.status, "errored", JSON.stringify(status))
        // The failed command's output reaches the run's error (and `git push`), not only "Command failed (7)".
        if (mode === "nonzero") for (const part of ["[effect-ci-command-error-v1]", "original failure", "xxxend", '"exitCode":7'])
          assert.ok(status.error.message.includes(part), `${part} in ${status.error.message}`)
      }
      const actual = await call("inspect", mode)
      assert.equal(actual.launches, 1, `${mode}: the command ran once`)
    }
  } finally { await runtime.dispose() }
})

// The Object restarts (a deploy) while its command runs: that incarnation's work and its notifyRun
// are gone. The next incarnation reports the launch lost, so the run fails now, not at its step's
// timeout (events.tla.ts waitingRunIsAwaited), even when nothing calls the Object again: its alarm wakes it. A launch it already reported is not reported again.
// A platform fault (the Object reset, its Container gone) loses a launch, never the check: the run
// launches it again in a fresh Container, the step's earlier commands first, and completes with the
// command's own result (models/events.tla.ts faultFree).
test("event-driven checks: a check lost to the Object's reset launches again in a fresh Container and passes", { timeout: 180_000 }, async () => {
  const require = createRequire(import.meta.url)
  const plugin = realpathSync(new URL("../../../apps/effect-ci/node_modules/@cloudflare/vite-plugin", import.meta.url))
  const { build } = require(require.resolve("esbuild", { paths: [plugin] }))
  const { Miniflare } = require(require.resolve("miniflare", { paths: [plugin] }))
  const bundle = await build({ stdin: { resolveDir: new URL(".", import.meta.url).pathname, loader: "ts", contents: `
    import {DurableObject,WorkflowEntrypoint} from 'cloudflare:workers';
    import * as Effect from 'effect/Effect';
    import * as CI from '@effect-ci/ci';
    import {makeRunner,WorkspaceContainer as Real} from './index.ts';
    import {SpanLog} from './spans.ts';
    const push=async(storage,key,value)=>{const list=await storage.get(key)??[];list.push(value);await storage.put(key,list);};
    export class WorkspaceContainer extends DurableObject {
      constructor(ctx,env){super(ctx,env);this.launching=new Set();this.spans=new SpanLog();this.launchHeartbeat=500;this.resumed=Real.prototype.resumeLaunches.call(this);}
      alarm(){return Real.prototype.alarm.call(this);}
      async runOver(){return false;}
      launchCheck(...args){return Real.prototype.launchCheck.apply(this,args);}
      reportLaunch(...args){return Real.prototype.reportLaunch.apply(this,args);}
      async checkSupersede(){return undefined;}
      async claimLineage(){return false;}
      async hasForkCheckout(id){return !!await this.ctx.storage.get('running')&&await this.ctx.storage.get('forkCheckout')===id;}
      async startFork(){}
      async checkoutFork(id){await this.ctx.storage.put('forkCheckout',id);await this.ctx.storage.put('running',true);await push(this.ctx.storage,'log','checkout');}
      async notifyRun(instance,type,payload){await(await this.ctx.exports.Native.get(instance)).sendEvent({type,payload});}
      async execute(...args){const[text]=args;
        if(args[7]?.granted!==undefined)await push(this.ctx.storage,'granted',text+': '+args[7].granted);
        // The install that comes with its check, in the same launch: it isn't the check's command.
        if(text.endsWith('install first')){
          if(this.checkCapture)throw Error('taken for the check');
          await push(this.ctx.storage,'log',text);
          if(text.startsWith('hangs')&&!await this.ctx.storage.get('started')){await this.ctx.storage.put('started',true);await new Promise(()=>{});}
          return text.startsWith('fails')?{exitCode:96,stdout:'',stderr:'no such version'}:{exitCode:0,stdout:'',stderr:'installed'};}
        // 'early': its Object is reset before the command starts, as while it waits for its turn.
        if(text.includes('early')&&!await this.ctx.storage.get('started')){await push(this.ctx.storage,'log','waits');await this.ctx.storage.put('started',true);await new Promise(()=>{});}
        await this.checkCapture?.begins();
        await push(this.ctx.storage,'log',text);
        const hangs=(await this.ctx.storage.get('log')).filter(line=>line===text).length===1;
        if(text.endsWith('test')&&hangs&&!await this.ctx.storage.get('started')){await this.ctx.storage.put('started',true);await new Promise(()=>{});}
        return{exitCode:0,stdout:text+' ok',stderr:''};}
      async interrupt(reason){await this.ctx.storage.put('running',false);await push(this.ctx.storage,'log','interrupt');}
      async reset(){this.ctx.abort('deploy');}
      async inspect(){return Object.fromEntries(await this.ctx.storage.list());}
    }
    export class Native extends WorkflowEntrypoint {
      async run(event,step){const runner=makeRunner({workspaceId:event.instanceId,repository:'https://github.com/acme/project',revision:'a'.repeat(40),
        binding:this.ctx.exports.WorkspaceContainer,step,cache:false,checkEvents:{instanceId:event.instanceId},
          ...(event.payload.first?{commandEnvironment:async(_step,secrets)=>({granted:secrets.join()})}:{})});
        const workspace=CI.Workspace.remote(event.instanceId,'/workspace',{provider:'cloudflare-container',value:{id:'live:checkout',size:0,checkout:true}});
        const out=[];
        if(event.payload.first){const said=[];
          const {stdout}=await Effect.runPromise(runner.executor.execute({command:'test',commandIndex:2,stepId:'test',options:{timeout:'45 seconds'},workspace,onOutput(){},secrets:event.payload.secrets,
            before:{command:event.payload.first,workspace,printed:({stderr})=>said.push(stderr)}}));
          return [stdout,...said];}
        for(const [commandIndex,command] of (event.instanceId==='early'?['EFFECT_CI_ALWAYS_CHECK=1 early']:['install',event.instanceId==='deploy'?'EFFECT_CI_ALWAYS_CHECK=1 test':'test']).entries())
          out.push((await Effect.runPromise(runner.executor.execute({command,commandIndex,stepId:'test',options:{timeout:'45 seconds'},workspace,onOutput(){}}))).stdout);
        return out;}
    }
    export default{async fetch(request,env,ctx){const p=await request.json();const object=ctx.exports.WorkspaceContainer.getByName(p.name??'lost');
      if(p.op==='start'){await ctx.exports.Native.create({id:p.name??'lost',params:p.params??{}});return Response.json({ok:true});}
      if(p.op==='status')return Response.json(await(await ctx.exports.Native.get(p.name??'lost')).status());
      if(p.op==='reset'){await object.reset().catch(()=>undefined);return Response.json({ok:true});}
      return Response.json(await object.inspect());}}
  ` }, bundle: true, write: false, format: "esm", target: "esnext", conditions: ["workerd", "import"], external: ["cloudflare:*", "node:*"] })
  const runtime = new Miniflare({ workers: [{ config: {
    name: "check-events-lost", compatibilityDate: "2026-10-07", compatibilityFlags: ["nodejs_compat"],
    manifest: { mainModule: "index.js", modules: { "index.js": { type: "esm", contents: bundle.outputFiles[0].text } } },
    exports: { WorkspaceContainer: { type: "durable-object", storage: "sqlite" }, Native: { type: "workflow", name: "check-events-lost" } },
  } }] })
  const call = async (op: string, name?: string, params?: object): Promise<any> =>
    (await runtime.dispatchFetch("https://fixture.invalid", { method: "POST", body: JSON.stringify({ op, name, params }) })).json()
  const fork = "lost:step=test"
  try {
    await call("start")
    for (let poll = 0; poll < 1000 && !(await call("inspect", fork)).started; poll++) await new Promise(resolve => setTimeout(resolve, 20))
    await call("reset", fork)
    let status: any
    for (let poll = 0; poll < 2000; poll++) {
      status = await call("status")
      if (["complete", "errored"].includes(status.status)) break
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    assert.equal(status.status, "complete", JSON.stringify(status))
    assert.deepEqual(status.output, ["install ok", "test ok"], "the command's own result, as a fault-free run")
    // The lost launch's Container is stopped; a fresh one checks out and runs the step's earlier command first.
    assert.deepEqual((await call("inspect", fork)).log, ["checkout", "install", "test", "interrupt", "checkout", "install", "test"])

    // A step that may ship something is never run twice: here one that always runs.
    await call("start", "deploy")
    const deploy = "deploy:step=test"
    for (let poll = 0; poll < 1000 && !(await call("inspect", deploy)).started; poll++) await new Promise(resolve => setTimeout(resolve, 20))
    await call("reset", deploy)
    for (let poll = 0; poll < 2000; poll++) {
      status = await call("status", "deploy")
      if (["complete", "errored"].includes(status.status)) break
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    assert.equal(status.status, "errored", JSON.stringify(status))
    assert.match(status.error.message, /Cloudflare restarted the host while it ran.*it wasn't run again: it may have done some of its work/)
    assert.doesNotMatch(status.error.message, /memory/)
    assert.deepEqual((await call("inspect", deploy)).log, ["checkout", "install", "EFFECT_CI_ALWAYS_CHECK=1 test"])

    // Unless it surely never started.
    await call("start", "early")
    const early = "early:step=test"
    for (let poll = 0; poll < 1000 && !(await call("inspect", early)).started; poll++) await new Promise(resolve => setTimeout(resolve, 20))
    await call("reset", early)
    for (let poll = 0; poll < 2000; poll++) {
      status = await call("status", "early")
      if (["complete", "errored"].includes(status.status)) break
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    assert.equal(status.status, "complete", JSON.stringify(status))
    assert.deepEqual((await call("inspect", early)).log, ["checkout", "waits", "interrupt", "checkout", "EFFECT_CI_ALWAYS_CHECK=1 early"])

    // An install in the check's own launch: every new launch has it again, and it is no start of the check, whose secrets it never gets.
    for (const [name, first, secrets, log] of [
      ["check-lost", "install first", [], ["checkout", "install first", "test", "interrupt", "checkout", "install first", "test"]],
      ["install-lost", "hangs install first", ["TOKEN"], ["checkout", "hangs install first", "interrupt", "checkout", "hangs install first", "test"]],
      ["secret-lost", "install first", ["TOKEN"], ["checkout", "install first", "test"]],
      ["install-fails", "fails install first", [], ["checkout", "fails install first"]],
    ] as const) {
      await call("start", name, { first, secrets })
      const object = `${name}:step=test`
      if (name !== "install-fails") {
        for (let poll = 0; poll < 1000 && !(await call("inspect", object)).started; poll++) await new Promise(resolve => setTimeout(resolve, 20))
        await call("reset", object)
      }
      for (let poll = 0; poll < 2000; poll++) {
        status = await call("status", name)
        if (["complete", "errored"].includes(status.status)) break
        await new Promise(resolve => setTimeout(resolve, 10))
      }
      const { log: ran, granted } = await call("inspect", object)
      assert.deepEqual(ran, log, name)
      assert.ok(granted.every((line: string) => line === (line.startsWith("test") ? `test: ${secrets.join()}` : `${first}: `)), granted.join("\n"))
      if (name === "secret-lost") assert.match(status.error.message, /it wasn't run again: it may have done some of its work/)
      else if (name === "install-fails") {
        for (const part of ["fails install first", "no such version", '"exitCode":96']) assert.ok(status.error.message.includes(part), status.error.message)
      } else assert.deepEqual(status.output, ["test ok", "installed"], JSON.stringify(status))
    }
  } finally { await runtime.dispose() }
})

test("event-driven checks: a deploy that restarts the Object while its Container runs on reports the command's own result", { timeout: 90_000 }, async () => {
  const require = createRequire(import.meta.url)
  const plugin = realpathSync(new URL("../../../apps/effect-ci/node_modules/@cloudflare/vite-plugin", import.meta.url))
  const { build } = require(require.resolve("esbuild", { paths: [plugin] }))
  const { Miniflare } = require(require.resolve("miniflare", { paths: [plugin] }))
  const bundle = await build({ stdin: { resolveDir: new URL(".", import.meta.url).pathname, loader: "ts", contents: `
    import {DurableObject,WorkflowEntrypoint} from 'cloudflare:workers';
    import * as Effect from 'effect/Effect';
    import * as CI from '@effect-ci/ci';
    import {makeRunner,WorkspaceContainer as Real} from './index.ts';
    import {SpanLog} from './spans.ts';
    const bytes=text=>new TextEncoder().encode(text).buffer;
    export class WorkspaceContainer extends DurableObject {
      constructor(ctx,env){super(ctx,env);this.launching=new Set();this.spans=new SpanLog();this.launchHeartbeat=500;this.resumed=Real.prototype.resumeLaunches.call(this);}
      alarm(){return Real.prototype.alarm.call(this);}
      async runOver(){return false;}
      launchCheck(...args){return Real.prototype.launchCheck.apply(this,args);}
      reportLaunch(...args){return Real.prototype.reportLaunch.apply(this,args);}
      reattachLaunch(...args){return Real.prototype.reattachLaunch.apply(this,args);}
      secretValues(){return [];}
      async checkSupersede(){return undefined;}
      async notifyRun(instance,type,payload){
        const sent=(await this.ctx.storage.get('sent')??0)+1;await this.ctx.storage.put('sent',sent);
        await(await this.ctx.exports.Native.get(instance)).sendEvent({type,payload});}
      async execute(){await this.checkCapture?.begins();await this.ctx.storage.put('started',true);await new Promise(()=>{});}
      // The Container the deploy left running: the command finished there and wrote its capture.
      container(){const storage=this.ctx.storage;return {running:true,async exec(argv){
        const script=argv[2]??'';const reply=(exitCode,stdout='',stderr='')=>({output:async()=>({exitCode,stdout:bytes(stdout),stderr:bytes(stderr)})});
        if(script.includes('part "$d/stdout"')){await storage.put('reattached',argv[4]);return reply(0,'{"version":1,"exitCode":0}\\n\\nsurvived\\n','');}
        return reply(0);}};}
      async interrupt(){}
      async reset(){this.ctx.abort('deploy');}
      async inspect(){return Object.fromEntries(await this.ctx.storage.list());}
    }
    export class Native extends WorkflowEntrypoint {
      async run(event,step){const runner=makeRunner({workspaceId:event.instanceId,repository:'https://github.com/acme/project',revision:'a'.repeat(40),
        binding:this.ctx.exports.WorkspaceContainer,step,cache:false,checkEvents:{instanceId:event.instanceId}});
        const result=await Effect.runPromise(runner.executor.execute({command:'test',commandIndex:0,stepId:'test',options:{timeout:'45 seconds'},
          workspace:CI.Workspace.remote(event.instanceId,'/workspace'),onOutput(){}}));
        return {exitCode:result.exitCode,stdout:result.stdout};}
    }
    export default{async fetch(request,env,ctx){const p=await request.json();const object=ctx.exports.WorkspaceContainer.getByName('deployed');
      if(p.op==='start'){await ctx.exports.Native.create({id:'deployed',params:{}});return Response.json({ok:true});}
      if(p.op==='status')return Response.json(await(await ctx.exports.Native.get('deployed')).status());
      if(p.op==='reset'){await object.reset().catch(()=>undefined);return Response.json({ok:true});}
      return Response.json(await object.inspect());}}
  ` }, bundle: true, write: false, format: "esm", target: "esnext", conditions: ["workerd", "import"], external: ["cloudflare:*", "node:*"] })
  const runtime = new Miniflare({ workers: [{ config: {
    name: "check-events-deployed", compatibilityDate: "2026-10-07", compatibilityFlags: ["nodejs_compat"],
    manifest: { mainModule: "index.js", modules: { "index.js": { type: "esm", contents: bundle.outputFiles[0].text } } },
    exports: { WorkspaceContainer: { type: "durable-object", storage: "sqlite" }, Native: { type: "workflow", name: "check-events-deployed" } },
  } }] })
  const call = async (op: string): Promise<any> => (await runtime.dispatchFetch("https://fixture.invalid", { method: "POST", body: JSON.stringify({ op }) })).json()
  try {
    await call("start")
    for (let poll = 0; poll < 1000 && !(await call("inspect")).started; poll++) await new Promise(resolve => setTimeout(resolve, 20))
    await call("reset")
    let status: any
    for (let poll = 0; poll < 2000; poll++) {
      status = await call("status")
      if (["complete", "errored"].includes(status.status)) break
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    assert.equal(status.status, "complete", JSON.stringify(status.error ?? status))
    assert.deepEqual(status.output, { exitCode: 0, stdout: "survived\n" }, "the command's own result, read from its capture")
    const state = await call("inspect")
    assert.match(String(state.reattached), /^\/tmp\/effect-ci-check-/, "read from the launch's own capture directory")
    assert.equal(state.sent, 1, "reported once")
  } finally { await runtime.dispose() }
})

// Live on 2026-12-22: every check of a project went over the Object's 128 MB there, and was lost when its Container went too.
test("event-driven checks: an Object reset while it reads what a finished command read reports that command's result, its Container gone or not", { timeout: 90_000 }, async () => {
  const require = createRequire(import.meta.url)
  const plugin = realpathSync(new URL("../../../apps/effect-ci/node_modules/@cloudflare/vite-plugin", import.meta.url))
  const { build } = require(require.resolve("esbuild", { paths: [plugin] }))
  const { Miniflare } = require(require.resolve("miniflare", { paths: [plugin] }))
  const bundle = await build({ stdin: { resolveDir: new URL(".", import.meta.url).pathname, loader: "ts", contents: `
    import {DurableObject,WorkflowEntrypoint} from 'cloudflare:workers';
    import * as Effect from 'effect/Effect';
    import * as CI from '@effect-ci/ci';
    import {makeRunner,WorkspaceContainer as Real} from './index.ts';
    import {SpanLog} from './spans.ts';
    const bytes=text=>new TextEncoder().encode(text).buffer;
    export class WorkspaceContainer extends DurableObject {
      constructor(ctx,env){super(ctx,env);this.launching=new Set();this.spans=new SpanLog();this.branchListeners=new Set();this.launchHeartbeat=500;this.resumed=Real.prototype.resumeLaunches.call(this);}
      alarm(){return Real.prototype.alarm.call(this);}
      async runOver(){return false;}
      launchCheck(...args){return Real.prototype.launchCheck.apply(this,args);}
      reportLaunch(...args){return Real.prototype.reportLaunch.apply(this,args);}
      // A branch with nothing to reuse. Its command ran, and this Object goes over its memory limit reading the trace.
      async checkSupersede(){const storage=this.ctx.storage;return {branch:'main',environment:'image',changes:async()=>undefined,coordinator:new Proxy({},{get:(_,name)=>name==='then'?undefined:async()=>undefined})};}
      async readFile(){this.ctx.abort('exceeded its memory limit');await new Promise(()=>{});}
      async notifyRun(instance,type,payload){
        const sent=(await this.ctx.storage.get('sent')??0)+1;await this.ctx.storage.put('sent',sent);
        await(await this.ctx.exports.Native.get(instance)).sendEvent({type,payload});}
      async execute(){await this.checkCapture?.begins();const runs=(await this.ctx.storage.get('runs')??0)+1;await this.ctx.storage.put('runs',runs);return {exitCode:0,stdout:'done',stderr:''};}
      container(){return {running:false};}
      async interrupt(){}
      async inspect(){return Object.fromEntries(await this.ctx.storage.list());}
    }
    export class Native extends WorkflowEntrypoint {
      async run(event,step){const runner=makeRunner({workspaceId:event.instanceId,repository:'https://github.com/acme/project',revision:'a'.repeat(40),
        binding:this.ctx.exports.WorkspaceContainer,step,cache:false,checkEvents:{instanceId:event.instanceId},supersede:{check:()=>true}});
        const result=await Effect.runPromise(runner.executor.execute({command:'test',commandIndex:0,stepId:'test',options:{timeout:'45 seconds'},
          workspace:CI.Workspace.remote(event.instanceId,'/workspace'),onOutput(){}}));
        return {exitCode:result.exitCode,stdout:result.stdout};}
    }
    export default{async fetch(request,env,ctx){const p=await request.json();const object=ctx.exports.WorkspaceContainer.getByName('finished');
      if(p.op==='start'){await ctx.exports.Native.create({id:'finished',params:{}});return Response.json({ok:true});}
      if(p.op==='status')return Response.json(await(await ctx.exports.Native.get('finished')).status());
      return Response.json(await object.inspect());}}
  ` }, bundle: true, write: false, format: "esm", target: "esnext", conditions: ["workerd", "import"], external: ["cloudflare:*", "node:*"] })
  const runtime = new Miniflare({ workers: [{ config: {
    name: "check-events-finished", compatibilityDate: "2026-10-07", compatibilityFlags: ["nodejs_compat"],
    manifest: { mainModule: "index.js", modules: { "index.js": { type: "esm", contents: bundle.outputFiles[0].text } } },
    exports: { WorkspaceContainer: { type: "durable-object", storage: "sqlite" }, Native: { type: "workflow", name: "check-events-finished" } },
  } }] })
  const call = async (op: string): Promise<any> => (await runtime.dispatchFetch("https://fixture.invalid", { method: "POST", body: JSON.stringify({ op }) })).json()
  try {
    await call("start")
    let status: any
    for (let poll = 0; poll < 2000; poll++) {
      status = await call("status")
      if (["complete", "errored"].includes(status.status)) break
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    assert.equal(status.status, "complete", JSON.stringify(status.error ?? status))
    assert.deepEqual(status.output, { exitCode: 0, stdout: "done" })
    const state = await call("inspect")
    assert.deepEqual([state.runs, state.sent], [1, 1], "run once, reported once")
  } finally { await runtime.dispose() }
})

// Someone stops the run (the dashboard, `cf`): a terminated Workflow runs no code, so the command's own
// Object notices, and stops it before it ships.
test("event-driven checks: a run stopped from outside takes its running command with it", { timeout: 90_000 }, async () => {
  const require = createRequire(import.meta.url)
  const plugin = realpathSync(new URL("../../../apps/effect-ci/node_modules/@cloudflare/vite-plugin", import.meta.url))
  const { build } = require(require.resolve("esbuild", { paths: [plugin] }))
  const { Miniflare } = require(require.resolve("miniflare", { paths: [plugin] }))
  const bundle = await build({ stdin: { resolveDir: new URL(".", import.meta.url).pathname, loader: "ts", contents: `
    import {DurableObject,WorkflowEntrypoint} from 'cloudflare:workers';
    import * as Effect from 'effect/Effect';
    import * as CI from '@effect-ci/ci';
    import {makeRunner,WorkspaceContainer as Real} from './index.ts';
    import {SpanLog} from './spans.ts';
    export class WorkspaceContainer extends DurableObject {
      launching=new Set();spans=new SpanLog();launchHeartbeat=300;stopTimeout=5000;running=true;beats=0;log=[];
      async alarm(){this.beats++;return Real.prototype.alarm.call(this);}
      async runOver(instance){return(await(await this.ctx.exports.Native.get(instance)).status()).status==='terminated';}
      launchCheck(...args){return Real.prototype.launchCheck.apply(this,args);}
      stopCheck(...args){return Real.prototype.stopCheck.apply(this,args);}
      async reportLaunch(){}
      async sweepDueSnapshots(){} async stopDue(){}
      async checkSupersede(){return undefined;}
      container(){return {running:this.running};}
      async execute(){await this.checkCapture?.begins();this.log.push('ships');await new Promise((_,reject)=>{this.kill=()=>reject(Error('Container stopped'));});}
      async interrupt(reason){this.log.push(reason);this.running=false;this.kill?.();}
      async freeSlot(instance,stepId){this.log.push('freed '+instance+' '+stepId);}
      inspect(){return{log:this.log,beats:this.beats};}
    }
    export class Native extends WorkflowEntrypoint {
      async run(event,step){const runner=makeRunner({workspaceId:event.instanceId,repository:'https://github.com/acme/project',revision:'a'.repeat(40),
        binding:this.ctx.exports.WorkspaceContainer,step,cache:false,checkEvents:{instanceId:event.instanceId}});
        await Effect.runPromise(runner.executor.execute({command:'deploy',commandIndex:0,stepId:'deploy',options:{timeout:'45 seconds'},
          workspace:CI.Workspace.remote(event.instanceId,'/workspace'),onOutput(){}}));}
    }
    export default{async fetch(request,env,ctx){const{op}=await request.json();
      if(op==='start')await ctx.exports.Native.create({id:'stopped',params:{}});
      if(op==='stop')await(await ctx.exports.Native.get('stopped')).terminate();
      return Response.json(await ctx.exports.WorkspaceContainer.getByName('stopped').inspect());}}
  ` }, bundle: true, write: false, format: "esm", target: "esnext", conditions: ["workerd", "import"], external: ["cloudflare:*", "node:*"] })
  const runtime = new Miniflare({ workers: [{ config: {
    name: "check-events-stopped", compatibilityDate: "2026-10-07", compatibilityFlags: ["nodejs_compat"],
    manifest: { mainModule: "index.js", modules: { "index.js": { type: "esm", contents: bundle.outputFiles[0].text } } },
    exports: { WorkspaceContainer: { type: "durable-object", storage: "sqlite" }, Native: { type: "workflow", name: "check-events-stopped" } },
  } }] })
  const call = async (op: string): Promise<{ log: string[]; beats: number }> => (await runtime.dispatchFetch("https://fixture.invalid", { method: "POST", body: JSON.stringify({ op }) })).json()
  const until = async (done: (state: { log: string[]; beats: number }) => boolean) => {
    for (let poll = 0; poll < 1000; poll++) { const state = await call("inspect"); if (done(state)) return state; await new Promise(resolve => setTimeout(resolve, 20)) }
    return call("inspect")
  }
  try {
    await call("start")
    assert.deepEqual((await until(({ beats }) => beats >= 2)).log, ["ships"], "a run that goes on keeps its command")
    await call("stop")
    assert.deepEqual((await until(({ log }) => log.length > 2)).log, ["ships", "Its run was stopped", "freed stopped deploy"], "and its slot is free")
  } finally { await runtime.dispose() }
})

// The run keeps the Container of a check that asked for an approval for a minute. When that run is gone
// (a terminated one runs no code), nobody else would stop it.
test("a Container that asked for an approval stops by itself, unless its run comes back", { timeout: 90_000 }, async () => {
  const require = createRequire(import.meta.url)
  const plugin = realpathSync(new URL("../../../apps/effect-ci/node_modules/@cloudflare/vite-plugin", import.meta.url))
  const { build } = require(require.resolve("esbuild", { paths: [plugin] }))
  const { Miniflare } = require(require.resolve("miniflare", { paths: [plugin] }))
  const bundle = await build({ stdin: { resolveDir: new URL(".", import.meta.url).pathname, loader: "ts", contents: `
    import {DurableObject} from 'cloudflare:workers';
    import {WorkspaceContainer as Real} from './index.ts';
    import {SpanLog} from './spans.ts';
    export class WorkspaceContainer extends DurableObject {
      launching=new Set();spans=new SpanLog();launchHeartbeat=60000;stopTimeout=5000;running=true;stops=[];stopRules=[];
      container(){return{running:this.running,snapshotContainer:async()=>{this.stopRules.push(!!await this.ctx.storage.get('stopBy'));return{id:'saved'};}};}
      async execute(command){return command==='ask'?{exitCode:4,stdout:'',stderr:'::effect-ci-approval-request::{}'}:{exitCode:0,stdout:'',stderr:''};}
      async interrupt(reason){this.stops.push(reason);this.running=false;}
      async freeSlot(instance,stepId){this.stops.push('freed '+instance+' '+stepId);}
      async workingMutation(){return this.running?{}:undefined;} async tookSnapshot(){} async releaseLineage(){}
      async notifyRun(){} async sweepDueSnapshots(){} async runOver(){return false;}
      async run(command){
        const id=crypto.randomUUID();
        await this.launchCheck({id,instance:'one',command,cwd:'.',stepId:'ship',options:{}});
        for(let i=0;i<200;i++){if((await this.ctx.storage.get('check-launch:'+id))?.finished&&!this.launching.size)break;await new Promise(r=>setTimeout(r,10));}
        await new Promise(r=>setTimeout(r,50));
        return this.state();
      }
      async state(){const stop=await this.ctx.storage.get('stopBy');return{leftMs:stop&&stop.at-Date.now(),holds:await this.holds(),stops:this.stops,stopRules:this.stopRules};}
      async save(){await this.checkpoint('awaiting approval').catch(e=>{this.failed=String(e)});return this.state();}
      async due(){const stop=await this.ctx.storage.get('stopBy');await this.ctx.storage.put('stopBy',{...stop,at:Date.now()});await this.stopDue();return this.state();}
    }
    for(const name of ['alarm','launchCheck','reportLaunch','stopBy','stopDue','holds','checkpoint'])WorkspaceContainer.prototype[name]=Real.prototype[name];
    export default{async fetch(request,env,ctx){const{name,op,args=[]}=await request.json();return Response.json(await ctx.exports.WorkspaceContainer.getByName(name)[op](...args));}}
  ` }, bundle: true, write: false, format: "esm", target: "esnext", conditions: ["workerd", "import"], external: ["cloudflare:*", "node:*"] })
  const runtime = new Miniflare({ workers: [{ config: {
    name: "approval-hold", compatibilityDate: "2026-10-07", compatibilityFlags: ["nodejs_compat"],
    manifest: { mainModule: "index.js", modules: { "index.js": { type: "esm", contents: bundle.outputFiles[0].text } } },
    exports: { WorkspaceContainer: { type: "durable-object", storage: "sqlite" } },
  } }] })
  type State = { leftMs?: number; holds: boolean; stops: string[]; stopRules: boolean[] }
  const call = async (name: string, op: string, ...args: unknown[]): Promise<State> => {
    const response = await runtime.dispatchFetch("https://fixture.invalid", { method: "POST", body: JSON.stringify({ name, op, args }) })
    return JSON.parse(await response.text())
  }
  try {
    const asked = await call("gone", "run", "ask")
    assert.ok(asked.leftMs! > 60_000 && asked.leftMs! <= 90_000, `stops within 90 s: ${asked.leftMs}`)
    assert.equal(asked.holds, true)
    const stopped = await call("gone", "due")
    assert.deepEqual([stopped.stops, stopped.holds, stopped.leftMs], [["Its run never came back with an answer", "freed one ship"], false, undefined])

    await call("answered", "run", "ask")
    const wentOn = await call("answered", "run", "ship")
    assert.deepEqual([wentOn.leftMs, wentOn.stops, wentOn.holds], [undefined, [], true], "the approved command keeps its Container")

    await call("saved", "run", "ask")
    assert.deepEqual((await call("saved", "save")).stopRules, [false], "a long save isn't stopped halfway")

    assert.equal((await call("never asked", "run", "ship")).leftMs, undefined)
  } finally { await runtime.dispose() }
})
