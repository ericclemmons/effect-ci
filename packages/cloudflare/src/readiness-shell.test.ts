import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { realpathSync } from "node:fs";
import test from "node:test";

test(
  "the real readiness method honors non-login policy before invoking project-modifiable startup files",
  { timeout: 30_000 },
  async () => {
    const require = createRequire(import.meta.url);
    const plugin = realpathSync(
      new URL("../../../apps/effect-ci/node_modules/@cloudflare/vite-plugin", import.meta.url),
    );
    const { build } = require(require.resolve("esbuild", { paths: [plugin] }));
    const { Miniflare } = require(require.resolve("miniflare", { paths: [plugin] }));
    const bundle = await build({
      stdin: {
        resolveDir: new URL(".", import.meta.url).pathname,
        loader: "ts",
        contents: `
    import{SpanLog,WorkspaceContainer}from'./index.ts';
    export default{async fetch(request){const commands=[],input=await request.json();
      let gitInstalled=false;
      if(input.start){
        // What the checkout asks first: it fails, or never answers.
        let asked=0,prepared=0;const running=new Promise(()=>{});
        const fork={__proto__:WorkspaceContainer.prototype,spans:new SpanLog(),container:()=>({running:false}),ctx:{storage:{get:async()=>undefined,delete:async()=>{}},waitUntil(){}},ensureRunning:async()=>{},
          gitPackCache:()=>({has:()=>++asked&&input.start==='fails'?Promise.reject(Error('no store')):running,take:async()=>undefined}),
          checkoutAncestors:async function*(){yield 'b'.repeat(40);await running;},prepareQuestions:async()=>{prepared++;throw Error('no commit');}};
        const start=()=>WorkspaceContainer.prototype.startFork.call(fork,'live:1','https://github.com/acme/private.git','a'.repeat(40));
        await start();await start();fork.forking=undefined;await start();
        if(input.start==='fails'){
          const before=asked;await Promise.all([1,2].map(()=>fork.gitAhead('https://github.com/acme/private.git','a'.repeat(40),'token')));
          return Response.json([before,asked]);
        }
        return Response.json([asked,prepared]);
      }
      const receiver={__proto__:WorkspaceContainer.prototype,spans:new SpanLog(),ensureRunning:async()=>{},markMutation:async()=>{},checkoutAncestors:async function*(){},run:async(argv)=>{
        commands.push([...argv]);
        if(argv.some(part=>String(part).startsWith('apt-get update')))gitInstalled=true;
        const prepare=argv[0]==='sh'&&String(argv[2]).includes('command -v git');
        return{exitCode:prepare&&input.missingGit&&!gitInstalled?3:0,stdout:'',stderr:''};}};
      if(input.checkout)await WorkspaceContainer.prototype.checkout.call(receiver,'https://github.com/acme/private.git','a'.repeat(40),'/workspace/repository',input);
      else await WorkspaceContainer.prototype.waitUntilReady.call(receiver,input);
      return Response.json(commands);
    }};
  `,
      },
      bundle: true,
      write: false,
      format: "esm",
      target: "esnext",
      conditions: ["workerd", "import"],
      external: ["cloudflare:*", "node:*"],
    });
    const runtime = new Miniflare({
      workers: [
        {
          config: {
            name: "readiness-shell-test",
            compatibilityDate: "2026-10-07",
            compatibilityFlags: ["nodejs_compat"],
            manifest: {
              mainModule: "index.js",
              modules: { "index.js": { type: "esm", contents: bundle.outputFiles[0].text } },
            },
          },
        },
      ],
    });
    const call = async (options: unknown) => {
      const response = await runtime.dispatchFetch("https://fixture.invalid", {
        method: "POST",
        body: JSON.stringify(options),
      });
      const text = await response.text();
      assert.equal(response.status, 200, text);
      return JSON.parse(text);
    };
    try {
      // A fork starts whatever its checkout asks first does. That is asked once, and once more for the checkout when nothing was found.
      assert.deepEqual(await call({ start: "waits" }), [1, 1], "asked and prepared once for a commit, and a preparation that fails stops nothing");
      assert.deepEqual(await call({ start: "fails" }), [1, 2]);
      assert.deepEqual(await call({ readyCommand: "fixed-ready", loginShell: false }), [
        ["/bin/sh", "-c", "fixed-ready"],
      ]);
      assert.deepEqual(await call({ readyCommand: "fixed-ready" }), [["sh", "-lc", "fixed-ready"]]);
      assert.deepEqual(await call({ loginShell: false }), []);
      for (const missingGit of [false, true]) {
        const commands = await call({ checkout: true, missingGit, loginShell: false });
        // One exec prepares the repository (git present, init, source identity): never a login shell.
        assert.deepEqual(commands[0].slice(0, 2), ["sh", "-c"]);
        assert.match(commands[0][2], /command -v git[\s\S]*git init[\s\S]*remote set-url origin/);
        assert.ok(commands.every((argv: string[]) => !argv.includes("-lc")));
        if (missingGit) {
          assert.match(commands[1][2], /^apt-get update/);
          assert.deepEqual(commands[2], commands[0]);
        }
      }
    } finally {
      await runtime.dispose();
    }
  },
);

test("a Container that can't start from its project's image starts from the default one; with no fallback it fails", async () => {
  const require = createRequire(import.meta.url);
  const plugin = realpathSync(new URL("../../../apps/effect-ci/node_modules/@cloudflare/vite-plugin", import.meta.url));
  const { build } = require(require.resolve("esbuild", { paths: [plugin] }));
  const { Miniflare } = require(require.resolve("miniflare", { paths: [plugin] }));
  const bundle = await build({
    stdin: { resolveDir: new URL(".", import.meta.url).pathname, loader: "ts", contents: `
      import { WorkspaceContainer } from "./index.ts";
      export default { async fetch(request) {
        const { options, broken, reset } = await request.json();
        const log = [], stored = new Map();
        const storage = { get: async key => stored.get(key), put: async (key, value) => { stored.set(key, value); }, delete: async key => stored.delete(key), sync: async () => {} };
        const container = { running: false, destroy: async () => { log.push("destroy"); container.running = false; },
          exec: async argv => { log.push(argv.join(" ")); return { output: async () => ({ exitCode: 0 }) }; } };
        const receiver = { ctx: { storage }, container: () => container, startWorkspace: async options => {
          log.push("start " + options.image); container.running = true;
          if (options.image === broken) throw new Error("no such image");
          if (options.image === reset) { log.push("Object restarts"); await new Promise(() => {}); }
        } };
        const ensure = () => WorkspaceContainer.prototype.ensureRunning.call(receiver, options);
        try {
          await Promise.race([ensure(), ...(reset ? [new Promise(resolve => setTimeout(resolve, 100))] : [])]);
          if (reset) await ensure();
        } catch (error) { log.push(error.message); }
        return Response.json(log);
      } };` },
    bundle: true, write: false, format: "esm", target: "esnext", conditions: ["workerd", "import"], external: ["cloudflare:*", "node:*"],
  });
  const runtime = new Miniflare({ workers: [{ config: { name: "fallback-image-test", compatibilityDate: "2026-10-07", compatibilityFlags: ["nodejs_compat"],
    manifest: { mainModule: "index.js", modules: { "index.js": { type: "esm", contents: bundle.outputFiles[0].text } } } } }] });
  const call = async (options: unknown, broken?: string, reset?: string) =>
    (await runtime.dispatchFetch("https://fixture.invalid", { method: "POST", body: JSON.stringify({ options, broken, reset }) })).json();
  try {
    assert.deepEqual(await call({ image: "baked", fallbackImage: "default" }), ["start baked"]);
    assert.deepEqual(await call({ image: "baked", fallbackImage: "default" }, "baked"), ["start baked", "destroy", "start default", "touch /tmp/effect-ci-other-image"]);
    // The Object restarts while the default image sets up: the next call finds a running Container and still marks it.
    assert.deepEqual(await call({ image: "baked", fallbackImage: "default" }, "baked", "default"),
      ["start baked", "destroy", "start default", "Object restarts", "touch /tmp/effect-ci-other-image"]);
    assert.deepEqual(await call({ image: "baked", fallbackImage: "default" }, undefined, "baked"), ["start baked", "Object restarts"]);
    assert.deepEqual(await call({ image: "baked" }, "baked"), ["start baked", "no such image"]);
  } finally { await runtime.dispose(); }
});
