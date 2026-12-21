import assert from "node:assert/strict";
import { realpath } from "node:fs/promises";
import { createRequire } from "node:module";
import test from "node:test";

const require = createRequire(import.meta.url);
const plugin = await realpath(new URL("../node_modules/@cloudflare/vite-plugin", import.meta.url));
const { Miniflare } = require(require.resolve("miniflare", { paths: [plugin] }));
const { build } = require(require.resolve("esbuild", { paths: [plugin] }));

// TRIM-DO: the host's receipts, run index and Container budget share one Object ("host"): each
// keeps its own keys, and the budget's reclaim alarm is the Object's one alarm.
test("the Host Object keeps receipts, the run index and the Container budget apart in one Object", { timeout: 60_000 }, async () => {
  const output = await build({
    stdin: { resolveDir: new URL(".", import.meta.url).pathname, loader: "ts", contents: `
      export { Host } from "./host-object.ts";
      export default { async fetch(request, env, ctx) {
        const host = ctx.exports.Host.getByName("host");
        const receipt = (evidence) => ({ claim: { evidence }, signature: "s" });
        await host.add("repo", "check", receipt("e1"));
        await host.setRunFor("repo", "a".repeat(40), "run-1");
        await host.setLanded("repo", "main", "a".repeat(40));
        const first = await host.acquire("run-1", "check");
        const second = await host.acquire("run-2", "check");
        const held = await host.inspect();
        const receipts = await host.forRepository("repo");
        await host.release("run-1", "check");
        const after = await host.inspect();
        // A repository's dependency image: a replaced one is kept a while, a failed build keeps the one in use.
        await host.setDependencyImage("repo", { name: "image-1", ref: "ref-1" }, 1000);
        await host.setDependencyImage("repo", { name: "image-2", ref: "ref-2" }, 2000);
        await host.failDependencyImage("repo", { name: "image-3", run: "run-3" });
        const dependencies = { now: await host.dependencyImage("repo"), other: await host.dependencyImage("repo-2") ?? null,
          early: await host.replacedDependencyImages(2000), due: await host.replacedDependencyImages(2001) };
        await host.forgetDependencyImage("ref-1");
        dependencies.left = await host.replacedDependencyImages(9000);
        // Setup's image finishing after main's own never takes its place; before it, main's replaces it.
        await host.setDependencyImage("repo", { name: "image-2", ref: "ref-late", temporary: true }, 9500);
        dependencies.late = [(await host.dependencyImage("repo")).image.ref, await host.replacedDependencyImages(9999)];
        await host.setDependencyImage("new", { name: "image-4", ref: "ref-setup", temporary: true }, 9600);
        await host.setDependencyImage("new", { name: "image-4", ref: "ref-main" }, 9700);
        dependencies.first = (await host.dependencyImage("new")).image;
        return Response.json({ first, second, held: Object.keys(held.leases), cap: held.cap, receipts: receipts.map(r => r.claim.evidence),
          run: await host.runFor("repo", "a".repeat(40)), landed: await host.landed("repo", "main", "a".repeat(40)),
          after: Object.keys(after.leases), dependencies });
      } };
    ` },
    bundle: true, write: false, format: "esm", target: "esnext", conditions: ["workerd", "import"], external: ["cloudflare:*", "node:*"],
  });
  const runtime = new Miniflare({ workers: [{ config: {
    name: "host-object", compatibilityDate: "2026-10-07", compatibilityFlags: ["nodejs_compat"],
    env: { EFFECT_CI_MAX_CONTAINERS: { type: "text", value: "1" } },
    manifest: { mainModule: "index.js", modules: { "index.js": { type: "esm", contents: output.outputFiles[0].text } } },
    exports: { Host: { type: "durable-object", storage: "sqlite" } },
  } }] });
  try {
    const result = await (await runtime.dispatchFetch("https://fixture.invalid")).json();
    assert.deepEqual(result, {
      first: true, second: false, held: ["run-1:check"], cap: 1, receipts: ["e1"], run: "run-1", landed: true,
      // run-2 is granted the freed slot; it has no Workflow here, so the Host frees it again.
      after: [],
      dependencies: { now: { image: { name: "image-2", ref: "ref-2" }, failed: { name: "image-3", run: "run-3" } }, other: null, early: [], due: ["ref-1"], left: [],
        late: ["ref-2", ["ref-late"]], first: { name: "image-4", ref: "ref-main" } },
    });
  } finally { await runtime.dispose(); }
});
