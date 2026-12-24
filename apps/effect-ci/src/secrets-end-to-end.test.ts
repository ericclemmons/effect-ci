// A secret, from the host's Worker to a real process and back out: the real WorkspaceContainer in workerd.
// Only the Container is this computer: its processes are real, and their HTTPS goes where the Container's would.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { secretPlaceholder } from "./secret-proxy.ts";

const require = createRequire(import.meta.url);
const plugin = await realpath(new URL("../node_modules/@cloudflare/vite-plugin", import.meta.url));
const { Miniflare } = require(require.resolve("miniflare", { paths: [plugin] }));
const { build } = require(require.resolve("esbuild", { paths: [plugin] }));

const bundled = build({
  stdin: { resolveDir: new URL(".", import.meta.url).pathname, loader: "ts", contents: `
    import {handedSecrets,WorkspaceContainer} from './host-secrets.ts';
    import {DurableObject} from 'cloudflare:workers';
    export class Probe extends DurableObject {
      constructor(ctx,env){
        super(ctx,env);
        this.capabilities={};
        const container={running:true,
          interceptOutboundHttp:async(host,binding)=>{this.capabilities[host]=binding.props;},
          interceptOutboundHttps:async(host,binding)=>{this.capabilities[host]=binding.props.capability;},
          exec:async(command,options)=>{
            const ran=await (await env.MACHINE.fetch('http://machine/',{method:'POST',body:JSON.stringify({command,env:options?.env??{}})})).json();
            return {output:async()=>({exitCode:ran.exitCode,stdout:new TextEncoder().encode(ran.stdout),stderr:new TextEncoder().encode(ran.stderr)})};
          }};
        this.host=Object.create(WorkspaceContainer.prototype);
        const props=o=>({props:o?.props});
        Object.defineProperties(this.host,{
          ctx:{value:{storage:ctx.storage,container,id:ctx.id,exports:{CredentialOutbound:props,TaskCacheOutbound:props,DeployOutbound:props,SecretOutbound:props}}},
          env:{value:env},
        });
      }
      async run(command,environment){
        if(command==='open'){await this.host.openForSsh();return this.capabilities;}
        return this.host.run(['sh','-c',command],undefined,{},false,environment);
      }
      /** The Container's HTTPS: to a host the proxy answers for, or straight out. */
      async fetch(request){
        const url=request.headers.get('x-test-url'),headers=new Headers(request.headers);
        headers.delete('x-test-url');
        // A deploy of the host restarts this Object, and the process runs on.
        if(new URL(url).pathname==='/after-restart')this.host.secrets=undefined;
        const sent=new Request(url,{method:request.method,headers,body:request.body,redirect:'manual'});
        const capability=this.capabilities[new URL(url).hostname];
        return capability?this.host.secretFetch(sent,capability):fetch(sent);
      }
    }
    export default {async fetch(request,env,ctx){
      const stub=ctx.exports.Probe.getByName('run');
      if(request.headers.has('x-test-url'))return stub.fetch(request);
      const {command,handed}=await request.json();
      return Response.json(await stub.run(command,{...(handed??handedSecrets(env)),EFFECT_CI_ENV:'API_TOKEN'}));
    }};
  ` },
  bundle: true, format: "esm", platform: "neutral", target: "esnext", write: false,
  external: ["cloudflare:workers", "node:*"], conditions: ["workerd", "import"],
});

/** Sends the process's fetch() to its host's proxy, as the Container's network does. */
const network = `const real = globalThis.fetch;
globalThis.fetch = async (input, init) => { const request = new Request(input, init), headers = new Headers(request.headers); headers.set("x-test-url", request.url);
  const answer = await real(process.env.TEST_NETWORK, { method: request.method, headers, redirect: "manual", ...(request.body ? { body: await request.text() } : {}) });
  const next = answer.headers.get("location");
  return next && request.redirect !== "manual" ? fetch(next, { headers: request.headers }) : answer; };`;

interface Seen { readonly url: string; readonly authorization: string | null; readonly body: string }

/** A host with these secrets, and one Container on it. */
const host = async (directory: string, seen: Seen[], secrets: Record<string, string>) => {
  let port = 0;
  const machine = async (request: Request) => {
    const { command, env } = await request.json() as { command: ReadonlyArray<string>; env: Record<string, string> };
    // The Container's own set-up, as root: there is no certificate to trust here.
    if (command.some(part => part.includes("update-ca-certificates"))) return Response.json({ exitCode: 0, stdout: "", stderr: "" });
    const { NODE_EXTRA_CA_CERTS: _, ...given } = env;
    const child = spawn(command[0]!, command.slice(1), { cwd: directory, env: { PATH: process.env.PATH, NODE_OPTIONS: `--import ${join(directory, "network.mjs")}`, TEST_NETWORK: `http://127.0.0.1:${port}/`, ...given } });
    let stdout = "", stderr = "";
    child.stdout.on("data", chunk => { stdout += chunk; }); child.stderr.on("data", chunk => { stderr += chunk; });
    const exitCode = await new Promise<number>(resolve => child.on("close", code => resolve(code ?? 1)));
    return Response.json({ exitCode, stdout, stderr });
  };
  const internet = async (request: Request) => {
    const url = new URL(request.url);
    seen.push({ url: request.url, authorization: request.headers.get("authorization"), body: await request.text() });
    return url.pathname === "/moved" ? Response.redirect(`https://elsewhere.example.com/?was=${request.headers.get("authorization")!.slice(7)}`, 302) : new Response("ok");
  };
  const runtime = new Miniflare({ workers: [{ config: {
    name: "secrets-end-to-end", compatibilityDate: "2026-10-07", compatibilityFlags: ["nodejs_compat"],
    manifest: { mainModule: "index.js", modules: { "index.js": { type: "esm", contents: (await bundled).outputFiles[0].text } } },
    exports: { Probe: { type: "durable-object", storage: "sqlite" } },
    env: { MACHINE: { type: "fetcher", handler: machine }, ...Object.fromEntries(Object.entries(secrets).map(([name, text]) => [name, { type: "text", value: text }])) },
  }, dev: { outboundService: { type: "fetcher", handler: internet } } }] });
  const server = createServer((request, response) => void (async () => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const { host: _, connection: _c, "content-length": _l, "transfer-encoding": _t, ...headers } = request.headers;
    const answer = await runtime.dispatchFetch("https://host.invalid/", { method: request.method, headers, redirect: "manual", ...(chunks.length ? { body: Buffer.concat(chunks) } : {}) });
    response.writeHead(answer.status, Object.fromEntries([...answer.headers].filter(([name]) => name === "location")));
    response.end(Buffer.from(await answer.arrayBuffer()));
  })().catch(error => { response.writeHead(500); response.end(String(error)); }));
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
  return {
    run: async (script: string, handed?: Record<string, string>) => {
      await writeFile(join(directory, "step.mjs"), script);
      const response = await runtime.dispatchFetch("https://host.invalid/", { method: "POST", body: JSON.stringify({ command: script === "open" ? script : "node step.mjs", ...(handed ? { handed } : {}) }) });
      const text = await response.text();
      assert.equal(response.status, 200, text);
      return JSON.parse(text) as { exitCode: number; stdout: string; stderr: string };
    },
    close: async () => { server.close(); await runtime.dispose(); },
  };
};

test("a real process never holds the secret; only its own host gets it, a redirect elsewhere doesn't, and a changed one is used at once", async t => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "effect-ci-secrets-")));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(join(directory, "network.mjs"), network);
  const listed = (value: string) => ({ EFFECT_CI_SECRET_API_TOKEN: JSON.stringify({ value, hosts: ["api.example.com"] }) });
  const seen: Seen[] = [], first = await host(directory, seen, listed("first-canary"));
  t.after(first.close);
  const step = `import { execSync } from "node:child_process"; import { writeFileSync } from "node:fs";
    writeFileSync("environment.txt", JSON.stringify(process.env) + execSync("env") + execSync("ps -E -ww -p " + process.pid + " 2>/dev/null || cat /proc/self/environ"));
    const headers = { authorization: "Bearer " + process.env.API_TOKEN };
    await fetch("https://api.example.com/user", { headers });
    await fetch("https://unlisted.example.com/", { headers });
    await fetch("https://api.example.com/moved", { headers });
    await fetch("https://api.example.com/gists", { method: "POST", headers, body: process.env.API_TOKEN });
    console.log("token", process.env.API_TOKEN); console.error(JSON.stringify(process.env));`;
  const ran = await first.run(step);
  assert.equal(ran.exitCode, 0, ran.stderr);
  const at = (url: string) => seen.filter(call => call.url.startsWith(url));
  assert.deepEqual(at("https://api.example.com/").map(call => call.authorization), Array(3).fill("Bearer first-canary"));
  assert.deepEqual([...at("https://unlisted.example.com/"), ...at("https://elsewhere.example.com/")].map(call => call.authorization), Array(2).fill("Bearer effect-ci-secret-API_TOKEN-end"));
  assert.equal(at("https://elsewhere.example.com/")[0]!.url, "https://elsewhere.example.com/?was=effect-ci-secret-API_TOKEN-end");
  assert.equal(at("https://api.example.com/gists")[0]!.body, "effect-ci-secret-API_TOKEN-end", "never in a body");
  assert.match(ran.stderr, /effect-ci: API_TOKEN was in the body of a request to api\.example\.com, where it stays a placeholder\./);
  const files = await Promise.all((await readdir(directory)).map(name => readFile(join(directory, name), "utf8")));
  assert.ok(files.some(text => text.includes("effect-ci-secret-API_TOKEN-end")), "the step's environment is in a file");
  assert.doesNotMatch([...files, ran.stdout, ran.stderr].join("\n"), /first-canary/);

  // Changed. The run's Workflow may still have the old value, or hand over the value itself: the process gets neither.
  const second = await host(directory, seen, listed("second-canary"));
  t.after(second.close);
  for (const handed of [{ API_TOKEN: "first-canary" }, { API_TOKEN: "second-canary" }, { API_TOKEN: "effect-ci-secret-API_TOKEN-end" }]) {
    seen.length = 0;
    const rotated = await second.run(step, handed);
    assert.equal(at("https://api.example.com/user")[0]!.authorization, "Bearer second-canary");
    assert.doesNotMatch([await readFile(join(directory, "environment.txt"), "utf8"), rotated.stdout, rotated.stderr].join("\n"), /canary/);
  }
  seen.length = 0;
  await second.run(`await fetch("https://api.example.com/after-restart", { headers: { authorization: "Bearer " + process.env.API_TOKEN } })`);
  assert.equal(seen[0]!.authorization, "Bearer second-canary", "also when the host restarts while the step runs");
  // Nothing took it to its host: a failed step says so, a passing one doesn't.
  const lost = await second.run(`await fetch("https://unlisted.example.com/", { headers: { authorization: process.env.API_TOKEN } }); process.exit(1)`);
  assert.match(lost.stderr, /effect-ci: API_TOKEN is a placeholder in this step, and no request took it to api\.example\.com over HTTPS\. To let it go to another host too, set it again: ci secrets set API_TOKEN --host api\.example\.com --host <other host>\n/);
  assert.equal((await second.run("console.log(1)")).stderr, "");

  // `ci ssh` opened the Container: a placeholder it still has is worth nothing, in no later command either. Its credential and task cache are off.
  const opened = await second.run("open") as unknown as Record<string, unknown>;
  assert.deepEqual(opened["credential.ci"], { open: true });
  seen.length = 0;
  await second.run(step);
  assert.deepEqual(at("https://api.example.com/user").map(call => call.authorization), ["Bearer effect-ci-secret-API_TOKEN-end"]);

  // Removed: the step has nothing, and an old placeholder is worth nothing. That it fails by name: secret-grants.test.ts, project-env.test.ts.
  const third = await host(directory, seen, {});
  t.after(third.close);
  assert.match((await third.run("console.log(process.env.API_TOKEN)")).stdout, /^undefined/);
  seen.length = 0;
  await third.run(step, { API_TOKEN: "effect-ci-secret-API_TOKEN-end" });
  assert.equal(at("https://api.example.com/user")[0]!.authorization, "Bearer effect-ci-secret-API_TOKEN-end");
});

test("the Slack token is the host's own: a step gets nothing for it, and a placeholder it makes up isn't filled in", async t => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "effect-ci-slack-token-")));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(join(directory, "network.mjs"), network);
  const seen: Seen[] = [], own = await host(directory, seen, { EFFECT_CI_SECRET_SLACK_BOT_TOKEN: JSON.stringify({ value: "xoxb-canary", hosts: ["slack.com"] }) });
  t.after(own.close);
  const ran = await own.run(`console.log("given:", process.env.SLACK_BOT_TOKEN);
    await fetch("https://slack.com/api/chat.postMessage", { headers: { authorization: "Bearer " + ${JSON.stringify(secretPlaceholder("SLACK_BOT_TOKEN"))} } });`);
  assert.equal(ran.exitCode, 0, ran.stderr);
  assert.match(ran.stdout, /given: undefined/);
  assert.equal(seen.length, 1);
  assert.doesNotMatch(JSON.stringify(seen), /xoxb-canary/);
});
