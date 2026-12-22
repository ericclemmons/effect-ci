import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const require = createRequire(import.meta.url);
const plugin = realpathSync(new URL("../node_modules/@cloudflare/vite-plugin", import.meta.url));
const { build } = require(require.resolve("esbuild", { paths: [plugin] }));
const { Miniflare } = require(require.resolve("miniflare", { paths: [plugin] }));

// Four checks nobody had answered held all four slots of a host, and the next push waited for days.
// The runner, the Workflows, their events and the host's budget are real; the Container is a stand-in
// that says when it starts, stops and runs a command.
const worker = `
  import { DurableObject, WorkflowEntrypoint } from "cloudflare:workers";
  import * as Effect from "effect/Effect";
  import * as CI from "@effect-ci/ci";
  import { makeRunner, runCheckout } from "@effect-ci/cloudflare";
  import { workspaceFanout } from "../../../packages/cloudflare/src/workspace-fanout.ts";
  import { containerSlotEventType } from "./container-budget.ts";
  export { Host } from "./host-object.ts";

  export class Log extends DurableObject {
    async add(run, what) { const all = await this.all(); all.push([run, what]); await this.ctx.storage.put("log", all); }
    async all() { return await this.ctx.storage.get("log") ?? []; }
  }
  const log = (exports, run, what) => exports.Log.getByName("log").add(run, what);

  export class WorkspaceContainer extends DurableObject {
    get run() { return this.ctx.id.name.split(":")[0]; }
    async up(from) { if (await this.ctx.storage.get("up")) return; await this.ctx.storage.put("up", true); await log(this.ctx.exports, this.run, "start" + from); }
    async down() { if (!await this.ctx.storage.get("up")) return; await this.ctx.storage.delete("up"); await log(this.ctx.exports, this.run, "stop"); }
    async claimLineage() { return false; }
    async hasForkCheckout() { return !!await this.ctx.storage.get("up"); }
    async startFork() { await this.up(""); }
    async checkoutFork() { await this.up(""); }
    async exists() { return true; }
    async readFile() { return "{}"; }
    async commitLive(name) { return { id: "live:" + name, name, size: 0 }; }
    async checkpoint(name) { return { id: "saved " + name, name, size: 1 }; }
    async interrupt() { await this.down(); }
    async restore(snapshot) { await this.down(); await this.up(" from " + snapshot.id); }
    async launchCheck({ id, instance, command, stepId }) {
      await log(this.ctx.exports, this.run, command);
      this.ctx.waitUntil((async () => {
        await new Promise(resolve => setTimeout(resolve, 200));
        // The project's CLI stops with exit 4 to ask; approved, it goes on.
        await (await this.ctx.exports.EffectCIWorkflow.get(instance)).sendEvent({ type: "check-" + id,
          payload: { exitCode: command === "ship" ? 4 : 0, stdout: "", stderr: "" } });
      })());
    }
  }

  const checkout = run => Effect.succeed(runCheckout(run, "a".repeat(40)));
  // The host's own approval steps (standalone-program.ts runGoals): save, ask, restore, go on.
  const ship = run => CI.workflow("ship", function* () {
    yield* CI.step("ship", function* () {
      const workspace = yield* checkout(run);
      yield* workspace.exec("install");
      yield* workspace.exec("ship").pipe(Effect.catch(() => Effect.gen(function* () {
        const saved = yield* workspace.checkpoint("awaiting approval 1");
        yield* (yield* CI.Approval).request({ title: "Ship it?", summary: "" });
        yield* (yield* saved.restore()).exec("ship approved");
      })));
    });
  });
  const push = run => CI.workflow("push", function* () { yield* CI.step("test", function* () { yield* (yield* checkout(run)).exec("test"); }); });

  export class EffectCIWorkflow extends WorkflowEntrypoint {
    async run({ instanceId: run, payload }, step) {
      const host = this.ctx.exports.Host.getByName("host");
      const definition = payload.ship ? ship(run) : push(run);
      const source = { kind: "git", repository: "https://example.invalid/acme.git", revision: "a".repeat(40) };
      const runner = makeRunner({ binding: this.ctx.exports.WorkspaceContainer, workspaceId: run, repository: source.repository, revision: source.revision,
        step, cache: false, checkEvents: { instanceId: run }, container: { image: "registry.cloudflare.com/acme/ci@sha256:" + "a".repeat(64) },
        containerSlots: { acquire: (id, turn) => host.acquire(run, id, turn), release: id => host.release(run, id), eventType: containerSlotEventType } });
      const event = { type: "push", payload: {}, revision: source.revision, source };
      const { plan } = await Effect.runPromise(CI.run(definition, { mode: "plan", output: "silent", ci: true, env: "cloudflare", event,
        source: { checkout: Effect.succeed(CI.Workspace.local("/plan")) } }));
      runner.planned([...workspaceFanout(plan)]);
      const approval = { request: () => Effect.tryPromise(async () =>
        (await step.waitForEvent("approval", { type: "answer", timeout: payload.expires ?? "1 hour" })).payload) };
      try {
        await Effect.runPromise(CI.run(definition, { ci: true, env: "cloudflare", event, output: "silent", approval, source: runner.source,
          executor: runner.executor, actionExecutor: runner.actionExecutor, workspaceFileSystem: runner.fileSystem, workspacePersistence: runner.persistence }));
      } finally {
        // The host's releaseCheck, as each check ends.
        const id = payload.ship ? "ship" : "test";
        await this.ctx.exports.WorkspaceContainer.getByName(run + ":step=" + id).interrupt();
        await host.release(run, id);
      }
      return "passed";
    }
  }

  export default { async fetch(request, env, ctx) {
    const { op, run, params } = await request.json(), runs = ctx.exports.EffectCIWorkflow;
    if (op === "start") await runs.create({ id: run, params });
    if (op === "answer") await (await runs.get(run)).sendEvent({ type: "answer", payload: { decision: params } });
    if (op === "status") return Response.json(await (await runs.get(run)).status());
    if (op === "log") return Response.json(await ctx.exports.Log.getByName("log").all());
    if (op === "budget") return Response.json(await ctx.exports.Host.getByName("host").inspect());
    return Response.json({});
  } };`;

test("a check waiting for an answer holds no slot, and asks for one again when it's answered", { timeout: 120_000 }, async t => {
  const bundle = await build({ stdin: { contents: worker, resolveDir: new URL(".", import.meta.url).pathname, loader: "ts" },
    bundle: true, write: false, format: "esm", target: "esnext", conditions: ["workerd", "import"], external: ["cloudflare:*", "node:*"] });
  const storage = mkdtempSync(join(tmpdir(), "effect-ci-approval-slots-"));
  const cap = 2;
  const open = () => new Miniflare({ resourcePersistencePath: storage, workers: [{ config: {
    name: "approval-slots", compatibilityDate: "2026-10-07", compatibilityFlags: ["nodejs_compat"],
    env: { EFFECT_CI_MAX_CONTAINERS: { type: "text", value: String(cap) } },
    manifest: { mainModule: "index.js", modules: { "index.js": { type: "esm", contents: bundle.outputFiles[0].text } } },
    exports: { EffectCIWorkflow: { type: "workflow", name: "approval-slots" }, ...Object.fromEntries(["Host", "Log", "WorkspaceContainer"].map(name =>
      [name, { type: "durable-object", storage: "sqlite" }])) },
  } }] });
  let runtime = open();
  t.after(async () => { await runtime.dispose(); rmSync(storage, { recursive: true, force: true }); });
  const call = async (op: string, run?: string, params?: unknown): Promise<any> =>
    (await runtime.dispatchFetch("https://fixture.invalid", { method: "POST", body: JSON.stringify({ op, run, params }) })).json();
  const until = async <A>(what: string, read: () => Promise<A | undefined | false>): Promise<A> => {
    for (let at = Date.now(); Date.now() - at < 30_000; await new Promise(resolve => setTimeout(resolve, 50))) { const value = await read(); if (value) return value; }
    throw new Error(`${what}\n${JSON.stringify(await call("log"))}\n${JSON.stringify(await call("budget"))}`);
  };
  const ended = (run: string) => until(`${run} ends`, async () => { const { status } = await call("status", run); return ["complete", "errored"].includes(status) && status; });
  const log = async (): Promise<Array<[string, string]>> => call("log");
  const of = async (run: string) => (await log()).filter(([name]) => name === run).map(([, what]) => what);
  const asked = ["install", "ship"], paused = ["start", ...asked, "stop"], shipped = [...paused, "start from saved awaiting approval 1", "ship approved", "stop"];

  const ships = ["ship-1", "ship-2", "ship-3", "ship-4", "ship-5"];
  for (const run of ships) await call("start", run, { ship: true });
  await call("start", "expires", { ship: true, expires: "3 seconds" });
  // Three times as many checks wait as there are slots, and they hold none.
  for (const run of ships) await until(`${run} waits`, async () => (await of(run)).at(-1) === "stop");
  assert.equal(await ended("expires"), "errored");
  await until("no slot is held", async () => !Object.keys((await call("budget")).leases).length);
  await call("start", "push", {});
  assert.equal(await ended("push"), "complete");
  for (const run of ships) assert.deepEqual(await of(run), paused, run);

  // The host restarts while they wait: each run replays what it did, and does none of it again.
  await runtime.dispose();
  runtime = open();
  await call("answer", "ship-5", "rejected");
  await Promise.all(ships.slice(0, 4).map(run => call("answer", run, "approved")));
  for (const run of ships.slice(0, 4)) {
    assert.equal(await ended(run), "complete", run);
    assert.deepEqual(await of(run), shipped, run);
  }
  // Rejected or expired: it ran nothing more, and started no Container for it.
  assert.equal(await ended("ship-5"), "errored");
  for (const run of ["ship-5", "expires"]) assert.deepEqual(await of(run), paused, run);

  // Answered all at once, they queue like any other check: never more Containers than slots.
  let running = 0, most = 0;
  for (const [, what] of await log()) { if (what.startsWith("start")) most = Math.max(most, ++running); if (what === "stop") running--; }
  assert.equal(running, 0);
  assert.equal(most, cap, JSON.stringify(await log()));
  const { leases, waiting } = await call("budget");
  assert.deepEqual({ leases, waiting }, { leases: {}, waiting: [] });
});
