import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { realpathSync } from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"

// Cloudflare's own trace of a run, in the local trace store: a span for each step that really ran,
// none for a replayed one, and of a failure only that it failed. A command's error can hold its
// output, and its output a secret.
test("a run's trace names its steps once, and holds nothing of a failure but that it failed", { timeout: 60_000 }, async () => {
  const require = createRequire(import.meta.url)
  const plugin = realpathSync(new URL("../../../apps/effect-ci/node_modules/@cloudflare/vite-plugin", import.meta.url))
  const { build } = require(require.resolve("esbuild", { paths: [plugin] }))
  const { Miniflare } = require(require.resolve("miniflare", { paths: [plugin] }))
  const bundle = await build({ stdin: { resolveDir: new URL(".", import.meta.url).pathname, loader: "ts", contents: `
    import {WorkflowEntrypoint} from 'cloudflare:workers';
    import {spanSteps} from './index.ts';
    export class Native extends WorkflowEntrypoint {
      async run(event,steps){const step=spanSteps(steps,{'ci.run':event.instanceId,'ci.commit':event.payload.commit});
        const kept=await step.do('checkout',async()=>'kept');
        let said;try{await step.do('install',{retries:{limit:0,delay:0}},async()=>{throw new Error('exit 1: token=SECRET-IN-OUTPUT');});}catch(error){said=error.message;}
        await step.waitForEvent('answer',{type:'answer',timeout:'1 hour'});
        await step.do('land',async()=>{});
        return{kept,said};}
    }
    export default{async fetch(request,env,ctx){const op=new URL(request.url).pathname.slice(1),runs=ctx.exports.Native;
      if(op==='start')await runs.create({id:'run-1',params:{commit:'abc123'}});
      if(op==='answer')await(await runs.get('run-1')).sendEvent({type:'answer',payload:{}});
      return Response.json(await(await runs.get('run-1')).status());}}
  ` }, bundle: true, write: false, format: "esm", target: "esnext", conditions: ["workerd", "import"], external: ["cloudflare:*", "node:*"] })
  const directory = await mkdtemp(join(tmpdir(), "effect-ci-spans-"))
  const start = () => new Miniflare({ unsafeObservability: true, unsafeLocalExplorer: true, resourcePersistencePath: directory, workers: [{ config: {
    name: "spans-runtime", compatibilityDate: "2026-10-07", compatibilityFlags: ["nodejs_compat"],
    manifest: { mainModule: "index.js", modules: { "index.js": { type: "esm", contents: bundle.outputFiles[0].text } } },
    exports: { Native: { type: "workflow", name: "spans" } },
  } }] })
  let runtime = start()
  const call = async (op: string): Promise<any> => (await runtime.dispatchFetch(`https://fixture.invalid/${op}`)).json()
  const until = async <A>(read: () => Promise<A>, done: (value: A) => boolean) => {
    for (;;) { const value = await read(); if (done(value)) return value; await new Promise(resolve => setTimeout(resolve, 50)) }
  }
  const spans = async (): Promise<string> => (await runtime.dispatchFetch("http://localhost/cdn-cgi/local/explorer/api/local/observability/query", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sql: "SELECT name, json(attributes) AS attributes FROM spans" }) })).text()
  const stepsIn = (body: string) => {
    const { result } = JSON.parse(body), rows = result.rows ?? result
    return (rows as any[]).map(row => Array.isArray(row) ? row : [row.name, row.attributes])
      .filter(([, attributes]) => String(attributes).includes("ci.run")).map(([name, attributes]) => {
        const { "ci.run": run, "ci.commit": commit, "ci.outcome": outcome } = JSON.parse(attributes)
        return [name, run, commit, outcome].join(" ")
      }).sort()
  }
  try {
    await call("start")
    await until(spans, body => stepsIn(body).length === 2)
    // The host restarts while the run waits: its first steps are replayed.
    await runtime.dispose()
    runtime = start()
    await call("answer")
    const { output } = await until(() => call("status"), status => ["complete", "errored"].includes(status.status))
    assert.equal(output.kept, "kept")
    assert.match(output.said, /SECRET-IN-OUTPUT/, "the run itself still gets the whole error")
    const trace = await until(spans, body => stepsIn(body).length >= 3)
    assert.deepEqual(stepsIn(trace), ["step.do: checkout run-1 abc123 passed", "step.do: install run-1 abc123 failed", "step.do: land run-1 abc123 passed"])
    assert.ok(!trace.includes("SECRET"), "no error text in any span")
  } finally { await runtime.dispose(); await rm(directory, { recursive: true, force: true }) }
})
