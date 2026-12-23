// A host run's Cloudflare credentials (a deploy ref's API token, an image build's registry
// push login) never enter the Container: its commands get placeholders, and the host's
// outbound HTTPS proxy adds the real ones. The real WorkspaceContainer, in real workerd,
// over a simulated container that records what each process would see.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { realpath } from "node:fs/promises";
import test from "node:test";

const require = createRequire(import.meta.url);
const plugin = await realpath(new URL("../node_modules/@cloudflare/vite-plugin", import.meta.url));
const { Miniflare } = require(require.resolve("miniflare", { paths: [plugin] }));
const { build } = require(require.resolve("esbuild", { paths: [plugin] }));

test("a step that reads its environment, or every process's, finds only placeholders for the host's Cloudflare credentials", async () => {
  const output = await build({
    stdin: { resolveDir: new URL(".", import.meta.url).pathname, loader: "ts", contents: `
      import {WorkspaceContainer} from './host-secrets.ts';
      import {DurableObject} from 'cloudflare:workers';
      export class Probe extends DurableObject {
        constructor(ctx,env){
          super(ctx,env);
          const calls=this.calls=[];
          const container={running:true,
            interceptOutboundHttp:async host=>{calls.push({http:host});},
            interceptOutboundHttps:async(host,binding)=>{calls.push({https:host,props:binding.props});},
            exec:async(command,options)=>{
              // The step prints what it can see: its own environment (like \`env\` or /proc/self/environ).
              calls.push({command:command.at(-1),env:options?.env??{},user:options?.user});
              return {output:async()=>({exitCode:0,stdout:new TextEncoder().encode(JSON.stringify(options?.env??{})),stderr:new Uint8Array()})};
            }};
          this.host=Object.create(WorkspaceContainer.prototype);
          Object.defineProperties(this.host,{
            ctx:{value:{storage:ctx.storage,container,id:ctx.id,exports:{
              CredentialOutbound:()=>({}),TaskCacheOutbound:o=>({props:o?.props}),DeployOutbound:o=>({props:o?.props})}}},
            env:{value:env},
          });
        }
        run(command,environment){return this.host.run(['sh','-c',command],'/workspace/repository',{user:'node'},false,environment);}
        proxy(url,capability,authorization){return this.host.deploymentFetch(new Request(url,{headers:{authorization}}),capability).then(r=>r.status);}
        inspect(){return this.calls;}
      }
      export default {async fetch(request,env,ctx){
        const stub=ctx.exports.Probe.getByName('deploy-credentials');
        const deploy=await stub.run('env',{CLOUDFLARE_API_TOKEN:'private-run-token',CLOUDFLARE_ACCOUNT_ID:'fixture-account',GITHUB_REF:'refs/heads/main'});
        const calls=await stub.inspect();
        const capability=calls.find(call=>call.https)?.props?.capability;
        const during=await stub.proxy('https://example.com/','wrong-capability','Bearer effect-ci-outbound-proxy');
        const push=await stub.run('env',{EFFECT_CI_REGISTRY_USER:'v1',EFFECT_CI_REGISTRY_PASSWORD:'private-push-password',EFFECT_CI_REGISTRY_REPOSITORY:'registry.cloudflare.com/fixture-account/host'});
        const plain=await stub.run('env',{GITHUB_REF:'refs/heads/feature'});
        const after=await stub.proxy('https://api.cloudflare.com/client/v4/accounts/fixture-account/workers/scripts',capability,'Bearer effect-ci-outbound-proxy');
        return Response.json({deploy,push,plain,during,after,calls:await stub.inspect()});
      }};
    ` },
    bundle: true, format: "esm", platform: "neutral", target: "esnext", write: false,
    external: ["cloudflare:workers", "node:*"], conditions: ["workerd", "import"],
  });
  const runtime = new Miniflare({ workers: [{ config: {
    name: "host-deploy-credentials-test", compatibilityDate: "2026-10-07", compatibilityFlags: ["nodejs_compat"],
    manifest: { mainModule: "index.js", modules: { "index.js": { type: "esm", contents: output.outputFiles[0].text } } },
    exports: { Probe: { type: "durable-object", storage: "sqlite" } },
    env: { EFFECT_CI_DEPLOY_ACCOUNT_ID: { type: "text", value: "fixture-account" } },
  } }] });
  try {
    const response = await runtime.dispatchFetch("https://fixture.invalid/");
    const body = await response.text();
    assert.equal(response.status, 200, body);
    const result = JSON.parse(body);
    const seen = (run: { stdout: string }) => JSON.parse(run.stdout) as Record<string, string>;
    assert.equal(seen(result.deploy).CLOUDFLARE_API_TOKEN, "effect-ci-outbound-proxy");
    assert.equal(seen(result.deploy).CLOUDFLARE_ACCOUNT_ID, "fixture-account", "the account id is not a secret");
    assert.equal(seen(result.deploy).NODE_EXTRA_CA_CERTS, "/etc/cloudflare/certs/cloudflare-containers-ca.crt");
    assert.equal(seen(result.push).EFFECT_CI_REGISTRY_PASSWORD, "effect-ci-outbound-proxy");
    assert.equal(seen(result.push).EFFECT_CI_REGISTRY_USER, "effect-ci-outbound-proxy");
    assert.equal(seen(result.plain).CLOUDFLARE_API_TOKEN, undefined);
    assert.ok(!body.includes("private-run-token") && !body.includes("private-push-password"),
      "no process, command or output ever held a real credential");
    // Cloudflare's HTTPS is intercepted, and the interception CA trusted as root, before the command runs.
    const calls = result.calls as Array<Record<string, any>>;
    const command = calls.findIndex(call => call.command === "env");
    const trust = calls.findIndex(call => call.command?.includes("update-ca-certificates"));
    assert.deepEqual(calls.slice(0, command).filter(call => call.https).map(call => call.https), ["api.cloudflare.com", "registry.cloudflare.com"]);
    assert.ok(trust >= 0 && trust < command && calls[trust]!.user === undefined, "the CA is trusted as root, before the step");
    assert.match(calls[trust]!.command, /\/etc\/docker\/certs\.d\/registry\.cloudflare\.com\/ca\.crt/);
    // The proxy answers only its own capability, and only while that command runs.
    assert.equal(result.during, 403);
    assert.equal(result.after, 403, "a later command without credentials leaves the proxy inactive");
  } finally { await runtime.dispose(); }
});

test("a workflow secret with hosts listed is a placeholder in every process; one without stays raw, as the operator's opt-in", async () => {
  const output = await build({
    stdin: { resolveDir: new URL(".", import.meta.url).pathname, loader: "ts", contents: `
      import {WorkspaceContainer} from './host-secrets.ts';
      import {DurableObject} from 'cloudflare:workers';
      export class Probe extends DurableObject {
        constructor(ctx,env){
          super(ctx,env);
          const calls=this.calls=[];
          const container={running:true,
            interceptOutboundHttp:async host=>{calls.push({http:host});},
            interceptOutboundHttps:async(host,binding)=>{calls.push({https:host,props:binding.props});},
            exec:async(command,options)=>{
              // What the step's process holds: its environment is /proc/<pid>/environ, and the
              // workflow module's process.env in the CLI.
              calls.push({command:command.at(-1),env:options?.env??{}});
              return {output:async()=>({exitCode:0,stdout:new TextEncoder().encode(JSON.stringify(options?.env??{})),stderr:new Uint8Array()})};
            }};
          this.host=Object.create(WorkspaceContainer.prototype);
          Object.defineProperties(this.host,{
            ctx:{value:{storage:ctx.storage,container,id:ctx.id,exports:{
              CredentialOutbound:()=>({}),TaskCacheOutbound:o=>({props:o?.props}),DeployOutbound:o=>({props:o?.props}),SecretOutbound:o=>({props:o?.props})}}},
            env:{value:env},
          });
        }
        run(command,environment){return this.host.run(['sh','-c',command],'/workspace/repository',{user:'node'},false,environment);}
        inspect(){return this.calls;}
      }
      export default {async fetch(request,env,ctx){
        const stub=ctx.exports.Probe.getByName('workflow-secrets');
        const given=await stub.run('cat /proc/*/environ',{GITHUB_TOKEN:env.EFFECT_CI_SECRET_GITHUB_TOKEN,NPM_TOKEN:env.EFFECT_CI_SECRET_NPM_TOKEN,EFFECT_CI_ENV:'GITHUB_TOKEN,NPM_TOKEN'});
        const both=await stub.run('cat /proc/*/environ',{GITHUB_TOKEN:env.EFFECT_CI_SECRET_GITHUB_TOKEN,CLOUDFLARE_API_TOKEN:'private-run-token',CLOUDFLARE_ACCOUNT_ID:'fixture-account'});
        const without=await stub.run('git clone https://github.com/acme/app.git',{GITHUB_REF:'refs/heads/feature'});
        return Response.json({given,both,without,calls:await stub.inspect()});
      }};
    ` },
    bundle: true, format: "esm", platform: "neutral", target: "esnext", write: false,
    external: ["cloudflare:workers", "node:*"], conditions: ["workerd", "import"],
  });
  const runtime = new Miniflare({ workers: [{ config: {
    name: "host-workflow-secrets-test", compatibilityDate: "2026-10-07", compatibilityFlags: ["nodejs_compat"],
    manifest: { mainModule: "index.js", modules: { "index.js": { type: "esm", contents: output.outputFiles[0].text } } },
    exports: { Probe: { type: "durable-object", storage: "sqlite" } },
    env: { EFFECT_CI_DEPLOY_ACCOUNT_ID: { type: "text", value: "fixture-account" },
      EFFECT_CI_SECRET_GITHUB_TOKEN: { type: "text", value: "ghp_private_fixture" },
      EFFECT_CI_SECRET_HOSTS_GITHUB_TOKEN: { type: "text", value: "api.github.com github.com" },
      EFFECT_CI_SECRET_NPM_TOKEN: { type: "text", value: "npm_raw_fixture" } },
  } }] });
  try {
    const response = await runtime.dispatchFetch("https://fixture.invalid/");
    const body = await response.text();
    assert.equal(response.status, 200, body);
    const result = JSON.parse(body);
    const seen = (run: { stdout: string }) => JSON.parse(run.stdout) as Record<string, string>;
    assert.equal(seen(result.given).GITHUB_TOKEN, "effect-ci-secret-GITHUB_TOKEN-end");
    assert.equal(seen(result.given).EFFECT_CI_ENV, "GITHUB_TOKEN,NPM_TOKEN", "CI.env still gates which steps get the placeholder");
    assert.equal(seen(result.given).NODE_EXTRA_CA_CERTS, "/etc/cloudflare/certs/cloudflare-containers-ca.crt");
    // No hosts listed: the operator chose a raw variable (an SSH key, a database password). Its output is still redacted.
    assert.equal(result.given.stdout.includes("npm_raw_fixture"), false);
    assert.equal(result.calls.find((call: any) => call.env?.NPM_TOKEN)?.env.NPM_TOKEN, "npm_raw_fixture");
    // With a deploy token too, each has its own placeholder and proxy.
    assert.equal(seen(result.both).GITHUB_TOKEN, "effect-ci-secret-GITHUB_TOKEN-end");
    assert.equal(seen(result.both).CLOUDFLARE_API_TOKEN, "effect-ci-outbound-proxy");
    // A command without the secret still reaches GitHub through the host (unchanged), trusting its CA.
    assert.equal(seen(result.without).GITHUB_TOKEN, undefined);
    assert.equal(seen(result.without).NODE_EXTRA_CA_CERTS, "/etc/cloudflare/certs/cloudflare-containers-ca.crt");
    const calls = result.calls as Array<Record<string, any>>;
    const intercepted = calls.filter(call => call.https).map(call => call.https);
    assert.deepEqual([...new Set(intercepted)].sort(), ["api.cloudflare.com", "api.github.com", "github.com", "registry.cloudflare.com"]);
    const first = calls.findIndex(call => call.command === "cat /proc/*/environ");
    assert.ok(calls.findIndex(call => call.command?.includes("update-ca-certificates")) < first, "the CA is trusted before the step");
    assert.ok(!JSON.stringify(calls.filter(call => call.command && !call.command.includes("update-ca")).map(call => call.env.GITHUB_TOKEN)).includes("ghp_private"),
      "no process ever held the listed secret");
  } finally { await runtime.dispose(); }
});
