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
        for (const commit of ["b", "c", "b"]) await host.setLanded("repo", "main", commit.repeat(40));
        const landings = (await host.landings("repo", "main")).map(commit => commit[0]);
        // What a queue run's task results count for (task-cache.ts): it passed, and led to the landing.
        const land = (name, base, run) => host.setLanded("tasks", "main", name, { base, run });
        const results = async () => (await host.landedTaskResults("tasks", "main")).map(({ commit, run, closed }) => [commit, ...(closed ? [run] : [])].join(" "));
        const before = Date.now();
        for (const run of ["run-a", "run-b", "run-d", "run-e"]) await host.closeTaskResults(run);
        const taskResults = [];
        await land("a", "0", "run-a"); await land("b", "a", "run-b"); await land("c", "b", "run-c"); taskResults.push(await results());
        const [{ closed }] = (await host.landedTaskResults("tasks", "main")).slice(-1);
        // Passed twice (a retried step): the first time stands, so nothing stored in between counts.
        await host.closeTaskResults("run-f"); await new Promise(resolve => setTimeout(resolve, 20)); const again = Date.now(); await host.closeTaskResults("run-f");
        await land("d", "a", "run-d"); taskResults.push(await results()); // main was set back to a.
        await land("e", "elsewhere", "run-e"); taskResults.push(await results());
        await land("f", "e", "run-f");
        const once = closed >= before && (await host.landedTaskResults("tasks", "main"))[0].closed < again;
        const first = await host.acquire("run-1", "check");
        const second = await host.acquire("run-2", "check");
        const held = await host.inspect();
        const receipts = await host.forRepository("repo");
        await host.release("run-1", "check");
        const after = await host.inspect();
        // A repository's dependency image: a replaced one is kept a while, a failed build keeps the one in use.
        await host.setDependencyImage("repo", { name: "image-1", ref: "ref-1", key: "k" }, 1000);
        await host.setDependencyImage("repo", { name: "image-2", ref: "ref-2", key: "k" }, 2000);
        await host.failDependencyImage("repo", { name: "image-3", run: "run-3" });
        const dependencies = { now: await host.dependencyImage("repo"), other: await host.dependencyImage("repo-2") ?? null,
          early: await host.replacedDependencyImages(2000), due: await host.replacedDependencyImages(2001) };
        await host.forgetDependencyImage("image-1");
        dependencies.left = await host.replacedDependencyImages(9000);
        return Response.json({ first, second, held: Object.keys(held.leases), cap: held.cap, receipts: receipts.map(r => r.claim.evidence),
          run: await host.runFor("repo", "a".repeat(40)), landed: await host.landed("repo", "main", "a".repeat(40)), landings, taskResults, once,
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
      first: true, second: false, held: ["run-1:check"], cap: 1, receipts: ["e1"], run: "run-1", landed: true, landings: ["b", "c", "a"],
      taskResults: [["c", "b run-b", "a run-a"], ["d run-d", "a run-a"], ["e run-e"]], once: true,
      // run-2 is granted the freed slot; it has no Workflow here, so the Host frees it again.
      after: [],
      dependencies: { now: { image: { name: "image-2", ref: "ref-2", key: "k" }, failed: { name: "image-3", run: "run-3" } }, other: null, early: [], due: ["image-1"], left: [] },
    });
  } finally { await runtime.dispose(); }
});

test("the Host Object counts what Containers use, and the budget only limits a host that has one", { timeout: 60_000 }, async () => {
  const output = await build({
    stdin: { resolveDir: new URL(".", import.meta.url).pathname, loader: "ts", contents: `
      export { Host } from "./host-object.ts";
      export default { async fetch(request, env, ctx) {
        const host = ctx.exports.Host.getByName("host");
        for (const usage of await request.json()) await host.meter(usage);
        return Response.json({ status: await host.budget(), notice: await host.budgetNotice() });
      } };
    ` },
    bundle: true, write: false, format: "esm", target: "esnext", conditions: ["workerd", "import"], external: ["cloudflare:*", "node:*"],
  });
  // One standard-4 hour with all 4 vCPUs busy: 12 GiB, 4 vCPU and 20 GB for 3600 s.
  const hour = 12 * 3600 * 0.0000025 + 4 * 3600 * 0.00002 + 20 * 3600 * 0.00000007;
  const usage = (id: string, done: boolean, seconds = 3600) => ({ id, seconds, cpuSeconds: seconds * 4, instance: "standard-4", done });
  const reports = [usage("a", false, 0), usage("a", false, 1800), usage("a", true), usage("b", false)];
  for (const [secret, budget, refused, first] of [
    [undefined, undefined, undefined],
    [JSON.stringify({ dollars: "off", day: 4 }), "off", undefined],
    [JSON.stringify({ dollars: 0.5, day: 4 }), 0.5, "this month's $0.5 budget is used"],
    ["not JSON", undefined, undefined],
    // What a new host was deployed with, until setup --budget writes another.
    [undefined, 50, undefined, JSON.stringify({ dollars: 50, day: 4 })],
    [JSON.stringify({ dollars: "off", day: 4 }), "off", undefined, JSON.stringify({ dollars: 50, day: 4 })],
  ] as const) {
    const runtime = new Miniflare({ workers: [{ config: {
      name: "host-budget", compatibilityDate: "2026-10-07", compatibilityFlags: ["nodejs_compat"],
      env: { EFFECT_CI_HOST_NAME: { type: "text", value: "my-host" }, ...(secret ? { EFFECT_CI_BUDGET: { type: "text", value: secret } } : {}), ...(first ? { EFFECT_CI_FIRST_BUDGET: { type: "text", value: first } } : {}) },
      manifest: { mainModule: "index.js", modules: { "index.js": { type: "esm", contents: output.outputFiles[0].text } } },
      exports: { Host: { type: "durable-object", storage: "sqlite" } },
    } }] });
    try {
      const { status, notice } = await (await runtime.dispatchFetch("https://fixture.invalid", { method: "POST", body: JSON.stringify(reports) })).json();
      assert.ok(Math.abs(status.used - 2 * hour) < 1e-9, `${status.used}: a and b each count once`);
      assert.equal(status.budget, budget);
      assert.equal(notice.refused, refused);
      if (refused) assert.equal(notice.lines[1], "Change: ci setup --name my-host --budget 25    (or: --budget off)");
      else assert.deepEqual(notice.lines, []);
    } finally { await runtime.dispose(); }
  }
});
