import assert from "node:assert/strict";
import { realpath } from "node:fs/promises";
import { createRequire } from "node:module";
import test from "node:test";

const require = createRequire(import.meta.url);
const plugin = await realpath(new URL("../node_modules/@cloudflare/vite-plugin", import.meta.url));
const { Miniflare } = require(require.resolve("miniflare", { paths: [plugin] }));
const { build } = require(require.resolve("esbuild", { paths: [plugin] }));

// TRIM-DO: a branch's supersede state, merge queue and (on the default branch) the repository's
// schedule share one Object. Each keeps its own keys, and they share its one alarm: disarming the
// schedule leaves the queue's due time armed and the branch's state whole.
test("the Branch Object keeps supersede state, queue and schedule apart, on one alarm", { timeout: 60_000 }, async () => {
  const output = await build({
    stdin: { resolveDir: new URL(".", import.meta.url).pathname, loader: "ts", contents: `
      import { queueCoordinator } from "@effect-ci/cloudflare";
      import { Branch as Base, wakeQueue } from "./branch-object.ts";
      import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
      export class EffectCIWorkflow extends WorkerEntrypoint {}
      export class Host extends DurableObject {}
      export class Branch extends Base {
        constructor(ctx, env) { super(ctx, { ...env, ARTIFACTS: {} }); }
        alarmAt() { return this.ctx.storage.getAlarm(); }
        stored() { return this.ctx.storage.list().then(all => [...all.keys()]); }
        queueDue(at) { return this.ctx.storage.put("alarm:queue", at); }
      }
      export default { async fetch(request, env, ctx) {
        const branch = ctx.exports.Branch.getByName("repo\\nmain");
        // A push that storage then refuses did only this.
        const pushed = { repo: "refused", repository: "https://storage.invalid/refused.git", branch: "main", commit: "b".repeat(40), origin: "https://host.invalid" };
        const [, before] = await wakeQueue(ctx.exports.Branch, pushed);
        const left = [await ctx.exports.Branch.getByName("refused\\nmain").stored(), await queueCoordinator(ctx.exports.Branch, pushed.repository, "main", pushed.commit).stored(), before ?? null];
        // Both schedules are hours away at any time of day, so the queue is always due first.
        const daily = (hours) => "0 " + (new Date().getUTCHours() + hours) % 24 + " * * *";
        const schedule = daily(6);
        await branch.push("a".repeat(40));
        const next = await branch.set("repo", schedule);
        const armed = await branch.alarmAt();
        const again = await branch.set("repo", schedule);
        // The queue is due sooner: the alarm follows the earliest, once either re-arms.
        const soon = Date.now() + 3_600_000;
        await branch.queueDue(soon);
        await branch.set("repo", daily(8));
        const earliest = await branch.alarmAt();
        await branch.set("repo", undefined);
        const afterDisarm = await branch.alarmAt();
        return Response.json({ next, armed, again, soon, earliest, afterDisarm, left, head: await branch.head() });
      } };
    ` },
    bundle: true, write: false, format: "esm", target: "esnext", conditions: ["workerd", "import"], external: ["cloudflare:*", "node:*"],
  });
  const runtime = new Miniflare({ workers: [{ config: {
    name: "branch-object", compatibilityDate: "2026-10-07", compatibilityFlags: ["nodejs_compat"],
    manifest: { mainModule: "index.js", modules: { "index.js": { type: "esm", contents: output.outputFiles[0].text } } },
    exports: { Branch: { type: "durable-object", storage: "sqlite" }, Host: { type: "durable-object", storage: "sqlite" } },
  } }] });
  try {
    const result = await (await runtime.dispatchFetch("https://fixture.invalid")).json() as Record<string, unknown>;
    assert.deepEqual(result.left, [[], [], null], "waking a queue and a commit's records stores nothing");
    assert.equal(result.armed, result.next, "the schedule arms the Object's alarm");
    assert.equal(result.again, result.next, "the same cron keeps its tick");
    assert.equal(result.earliest, result.soon, "the alarm is the earliest due time: the queue's");
    assert.equal(result.afterDisarm, result.soon, "disarming the schedule leaves the queue armed");
    assert.equal(result.head, "a".repeat(40), "and the branch's supersede state whole");
  } finally { await runtime.dispose(); }
});

test("a run whose check waits for another run's holds nothing: the Branch Object wakes it by event once that check ended", { timeout: 60_000 }, async () => {
  const output = await build({
    stdin: { resolveDir: new URL(".", import.meta.url).pathname, loader: "ts", contents: `
      import { Branch as Base } from "./branch-object.ts";
      import { DurableObject, WorkflowEntrypoint } from "cloudflare:workers";
      export class Host extends DurableObject {}
      export class Branch extends Base { constructor(ctx, env) { super(ctx, { ...env, ARTIFACTS: {} }); } }
      const waiter = (id, run) => ({ run: run + ":image-0123456789ab", stepId: "test", why: "waiting", event: "ended-" + id });
      export class EffectCIWorkflow extends WorkflowEntrypoint {
        async run({ instanceId, payload: { id, first } }, step) {
          const branch = this.ctx.exports.Branch.getByName("repo\\nfeature");
          const waits = await branch.tell(id, waiter(id, instanceId));
          // The other check may end before this run listens.
          if (first) await branch.update(id, { state: "passed" });
          return waits ? (await step.waitForEvent("waits", { type: "ended-" + id, timeout: "1 minute" })).type : "it had ended";
        }
      }
      export default { async fetch(request, env, ctx) {
        const { Branch, EffectCIWorkflow } = ctx.exports, branch = Branch.getByName("repo\\nfeature");
        const start = id => branch.start({ id, key: id, step: JSON.stringify([".", id]), label: id, run: "earlier-" + id, commit: "c1", state: "running", countsFor: [] });
        const over = async (name) => { const run = await EffectCIWorkflow.get(name); for (;;) { const { status, output, error } = await run.status(); if (status === "complete" || status === "errored") return output ?? error; await scheduler.wait(20); } };
        for (const id of ["passes", "stopped", "first"]) await start(id);
        await EffectCIWorkflow.create({ id: "a", params: { id: "passes" } });
        await EffectCIWorkflow.create({ id: "b", params: { id: "stopped" } });
        while (!(await branch.waiting("a")).length || !(await branch.waiting("b")).length) await scheduler.wait(20);
        const waiting = await branch.waiting("a");
        await branch.update("passes", { state: "passed" });
        await branch.ended("earlier-stopped");
        await EffectCIWorkflow.create({ id: "c", params: { id: "first", first: true } });
        await EffectCIWorkflow.create({ id: "d", params: { id: "passes" } });
        const told = await Promise.all(["a", "b", "c", "d"].map(over));
        while ((await branch.waiting("a")).length) await scheduler.wait(20);
        return Response.json({ waiting, told });
      } };
    ` },
    bundle: true, write: false, format: "esm", target: "esnext", conditions: ["workerd", "import"], external: ["cloudflare:*", "node:*"],
  });
  const runtime = new Miniflare({ workers: [{ config: {
    name: "branch-waits", compatibilityDate: "2026-10-07", compatibilityFlags: ["nodejs_compat"],
    manifest: { mainModule: "index.js", modules: { "index.js": { type: "esm", contents: output.outputFiles[0].text } } },
    exports: { Branch: { type: "durable-object", storage: "sqlite" }, Host: { type: "durable-object", storage: "sqlite" }, EffectCIWorkflow: { type: "workflow", name: "branch-waits" } },
  } }] });
  try {
    assert.deepEqual(await (await runtime.dispatchFetch("https://fixture.invalid")).json(), { waiting: ["test: waiting"], told: ["ended-passes", "ended-stopped", "ended-first", "it had ended"] });
  } finally { await runtime.dispose(); }
});
