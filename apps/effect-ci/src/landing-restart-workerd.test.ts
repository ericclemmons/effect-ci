// A landing whose queue Object restarts right after main moved, in workerd: the host's own Branch and Host Objects, Git
// endpoint and event dispatcher, and real Workflows. Only storage (Artifacts) and what a run checks are stand-ins; storage is an
// Object of its own, so a restart of the queue's Object, or of the whole host, takes nothing of it.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pkt, readPkts } from "./git-endpoint.ts";
import { landedRunId, queueRunId } from "./run-ids.ts";

const require = createRequire(import.meta.url);
const plugin = await realpath(new URL("../node_modules/@cloudflare/vite-plugin", import.meta.url));
const { Miniflare } = require(require.resolve("miniflare", { paths: [plugin] }));
const { build } = require(require.resolve("esbuild", { paths: [plugin] }));

/** How long after its last word a queue run still reads running. */
const completeMs = Number(process.env.COMPLETE_MS ?? 1500);
const contents = `
  import { DurableObject, WorkflowEntrypoint, exports } from "cloudflare:workers";
  import { gitEndpoint } from "./git-endpoint.ts";
  import { Branch as RealBranch, mergeQueue, nudgeQueue } from "./branch-object.ts";
  import { Host as RealHost } from "./host-object.ts";
  import { dispatchArtifactsPush } from "./artifacts-push.ts";
  import { settleRun } from "./merge-queue.ts";

  const zero = "0".repeat(40), remote = "https://0db135ec469e2f216fcea26426f29755.artifacts.cloudflare.net/git/acme-ci/app.git";
  const storage = () => exports.Storage.getByName("storage");
  const queueObject = () => exports.Branch.getByName("app\\nmain");
  // Artifacts: refs, and an event for each move of a branch, as its Workflow subscription delivers it.
  export class Storage extends DurableObject {
    async refs() { return Object.fromEntries(await this.ctx.storage.list({ prefix: "refs/" })); }
    async log(ref) { return await this.ctx.storage.get(ref) ?? await this.ctx.storage.get("refs/heads/" + ref); }
    async told() { return [...(await this.ctx.storage.list({ prefix: "told/" })).values()]; }
    async tell(what) { await this.ctx.storage.put("told/" + String(Date.now()).padStart(15, "0") + crypto.randomUUID(), what); }
    async arm(restart) { await this.ctx.storage.put("restart", restart); }
    async answers(now) { if (now) await this.ctx.storage.put("answers", now); return !!await this.ctx.storage.get("answers"); }
    /** Once: whether the queue's Object goes at this point. */
    async restartsAt(point) { if (await this.ctx.storage.get("restart") !== point) return false; await this.ctx.storage.delete("restart"); await this.tell("the queue's Object restarts: " + point); return true; }
    async receive(commands) {
      const answers = [];
      for (const [before, after, ref] of commands) {
        if ((await this.ctx.storage.get(ref) ?? zero) !== before) { answers.push("ng " + ref + " stale ref\\n"); continue; }
        if (after === zero) await this.ctx.storage.delete(ref); else await this.ctx.storage.put(ref, after);
        answers.push("ok " + ref + "\\n");
        if (!ref.startsWith("refs/heads/")) continue;
        await this.tell(ref + " " + before.slice(0, 7) + " → " + after.slice(0, 7));
        await exports.Pushed.create({ params: { type: "cf.artifacts.repo.pushed", source: { namespace: "acme-ci", repoName: "app" }, payload: { ref, before, after } } });
        if (ref === "refs/heads/main" && await this.restartsAt("main moved")) await queueObject().die().catch(() => {});
        // The whole host goes: whoever asked never hears.
        if (ref === "refs/heads/main" && await this.ctx.storage.get("restart") === "host") { await this.ctx.storage.delete("restart"); await this.tell("held"); await new Promise(() => setTimeout(() => {}, 1e8)); }
      }
      return answers;
    }
  }
  const parents = { ["e".repeat(40)]: ["c".repeat(40)] };
  const ARTIFACTS = { get: async () => ({
    info: async () => ({ remote, defaultBranch: "main" }),
    log: async ({ ref }) => { const hash = await storage().log(ref); return hash ? [{ hash }] : []; },
    readCommit: async hash => ({ hash, parents: parents[hash] ?? [], treeHash: "f".repeat(40), message: "", author: { name: "a", email: "a@example.invalid" }, authoredAt: 1, committedAt: 1 }),
    readTree: async () => [],
    createToken: async () => ({ plaintext: "token" }),
    [Symbol.dispose]() {},
  }) };
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (!String(url).startsWith(remote)) return realFetch(url, init);
    const body = new Uint8Array(await new Response(init.body).arrayBuffer()), commands = [];
    for (let offset = 0; offset + 4 <= body.length;) {
      const length = parseInt(new TextDecoder().decode(body.subarray(offset, offset + 4)), 16);
      if (!length) break;
      commands.push(new TextDecoder().decode(body.subarray(offset + 4, offset + length)).split("\\0")[0].trim().split(" "));
      offset += length;
    }
    const line = text => (new TextEncoder().encode(text).length + 4).toString(16).padStart(4, "0") + text;
    return new Response(line("unpack ok\\n") + (await storage().receive(commands)).map(line).join("") + "0000");
  };
  const hosted = env => ({ ...env, ARTIFACTS, EFFECT_CI_ARTIFACTS_NAMESPACE: "acme-ci" });
  const index = () => exports.Host.getByName("host");

  export class Host extends RealHost {
    async setLanded(repo, branch, revision) { await super.setLanded(repo, branch, revision); if (await storage().restartsAt("landed recorded")) await queueObject().die().catch(() => {}); }
    async startPlan(repo, ref, run) { await super.startPlan(repo, ref, run); if (await storage().restartsAt("main's run announced")) await queueObject().die().catch(() => {}); }
  }
  export class Branch extends RealBranch {
    constructor(ctx, env) { super(ctx, hosted(env)); }
    die() { this.ctx.abort("the host was updated"); }
    async look() { const state = await this.ctx.storage.get("queue:state"); return { entries: state?.entries ?? [], done: state?.done ?? [], alarm: await this.ctx.storage.getAlarm() }; }
  }
  // Told so (/answers): no check has to run in the queue, an earlier run answers each commit there; main's own run is asked for as ever.
  RealBranch.answered = () => async ({ queue }) => queue && await storage().answers() ? { run: "earlier", commit: "a".repeat(40) } : undefined;
  // As standalone-worker.ts ArtifactsPushWorkflow.
  export class Pushed extends WorkflowEntrypoint {
    async run(event, step) {
      return await step.do("start run", async () => { const result = await dispatchArtifactsPush(event.payload, hosted(this.env), exports.EffectCIWorkflow, index()); await storage().tell("event " + event.payload.payload.after.slice(0, 7) + ": " + JSON.stringify(result)); return result; });
    }
  }
  // One check, and a deploy on main; its end as standalone-worker.ts EffectCIWorkflow.
  export class EffectCIWorkflow extends WorkflowEntrypoint {
    async run({ instanceId, payload: { ref, revision, queue } }, step) {
      let passed = false;
      try {
        await step.do("check", async () => { await scheduler.wait(300); return { stdout: "check passed on " + revision.slice(0, 7) }; });
        if (!queue && ref === "refs/heads/main") await step.do("deploy", async () => { await storage().tell("DEPLOYED " + revision.slice(0, 7)); return { stdout: "deployed " + revision.slice(0, 7) }; });
        passed = true;
      } finally {
        await settleRun({ passed, revoke: async () => {}, nudge: async passed => { if (queue) await nudgeQueue(exports.Branch, "app", queue.base, passed ? instanceId : undefined).catch(error => console.warn("[merge-queue] nudge failed", String(error))); } });
        // Cloudflare reads its instance complete only a while after it returned.
        if (queue) await scheduler.wait(${completeMs});
      }
    }
  }
  export default { async fetch(request, env, context) {
    const { pathname } = new URL(request.url);
    if (pathname.startsWith("/arm/")) { await storage().arm(decodeURIComponent(pathname.slice(5))); return Response.json({}); }
    if (pathname === "/answers") return Response.json(await storage().answers(true));
    if (pathname === "/state") return Response.json({ refs: await storage().refs(), told: await storage().told(), queue: await queueObject().look() });
    if (pathname.startsWith("/run/")) return Response.json(await exports.EffectCIWorkflow.get(pathname.slice(5)).then(async run => (await run.status()).status, () => "no such run"));
    if (pathname.startsWith("/landed/")) return Response.json(await index().landed("app", "main", pathname.slice(8)));
    return gitEndpoint(request, { environment: hosted(env), workflow: exports.EffectCIWorkflow, index: index(), runUrl: id => "https://host.invalid/runs/" + id,
      queue: (repo, branch) => mergeQueue(exports.Branch, repo, branch, "https://host.invalid"), pollMs: 250,
      events: async (id, cursor) => {
        const subscription = await (await exports.EffectCIWorkflow.get(id)).subscribe(cursor === undefined ? undefined : { cursor });
        return new Response(new ReadableStream({
          async pull(controller) { const event = await subscription.next(); if (event.done) { controller.close(); subscription[Symbol.dispose](); return; } controller.enqueue(new TextEncoder().encode(JSON.stringify(event.value) + "\\n")); },
          cancel() { subscription[Symbol.dispose](); } }));
      } });
  } };
`;

const bundle = await build({ stdin: { contents, resolveDir: new URL(".", import.meta.url).pathname, loader: "ts" }, bundle: true, write: false, format: "esm", target: "esnext", platform: "neutral",
  conditions: ["workerd", "import"], external: ["cloudflare:*", "node:*"], logLevel: "error" });
const open = (persist: string) => new Miniflare({ resourcePersistencePath: persist, workers: [{ config: { name: "landing-restart", compatibilityDate: "2026-10-07", compatibilityFlags: ["nodejs_compat"],
  manifest: { mainModule: "index.js", modules: { "index.js": { type: "esm", contents: bundle.outputFiles[0].text } } },
  exports: { EffectCIWorkflow: { type: "workflow", name: "landing-restart-run" }, Pushed: { type: "workflow", name: "landing-restart-pushed" },
    ...Object.fromEntries(["Branch", "Host", "Storage"].map(name => [name, { type: "durable-object", storage: "sqlite" }])) } } }] });

const zero = "0".repeat(40), [first, second] = ["c", "e"].map(letter => letter.repeat(40)) as [string, string];
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
interface State { readonly refs: Record<string, string>; readonly told: string[]; readonly queue: { readonly entries: unknown[]; readonly done: Array<{ readonly done?: unknown; readonly lines: string[] }>; readonly alarm: number | null } }

const host = () => {
  const persist = mkdtempSync(join(tmpdir(), "effect-ci-landing-restart-"));
  let runtime = open(persist);
  const read = async <A>(path: string) => await (await runtime.dispatchFetch(`https://host.invalid${path}`)).json() as A;
  return { read, close: async () => { await runtime.dispose(); rmSync(persist, { recursive: true, force: true }); },
    /** Everything stops at once, and starts again with what it stored. */
    restart: async () => { await runtime.dispose(); runtime = open(persist); },
    /** `git push` to main: what the pusher reads, and Git's report. */
    push: async (before: string, after: string) => {
      const body = new Uint8Array([...pkt(`${before} ${after} refs/heads/main\0 report-status side-band-64k object-format=sha1 agent=git/2.50\n`), ...new TextEncoder().encode("0000PACK")]);
      const response = await runtime.dispatchFetch("https://host.invalid/git/app.git/git-receive-pack", { method: "POST", body });
      const answer = new Uint8Array(await response.arrayBuffer()), packets = readPkts(answer).lines, of = (band: number) => packets.filter(packet => packet[0] === band).map(packet => new TextDecoder().decode(packet.subarray(1))).join("");
      return { said: of(2).trimEnd().split("\n").map(line => line.replace(/^effect-ci: /, "")), report: of(1) };
    },
    /** Nothing is under way any more: no alarm is set, every event was delivered, and nothing changed for 3 s. An entry that still waits then waits for ever. */
    quiet: async () => {
      let before = "", since = 0;
      for (let tries = 0; tries < 300; tries++) {
        const state = await read<State>("/state"), now = JSON.stringify(state), moves = state.told.filter(line => line.startsWith("refs/heads/main")).length, events = state.told.filter(line => line.startsWith("event ")).length;
        since = now === before ? since + 1 : 0;
        before = now;
        if (state.queue.alarm === null && moves > 0 && events >= moves && since >= 15) return state;
        await wait(200);
      }
      throw Error(`never quiet: ${JSON.stringify(await read("/state"))}`);
    } };
};

const later = Number(process.env.LATER_MS ?? 1000);
const kinds = [["its checks ran in the queue", false], ["no check had to run in the queue", true]] as const;
for (const [kind, answers] of kinds) for (const point of ["main moved", "landed recorded", "main's run announced"]) test(`in workerd, ${kind}; the queue's Object restarts right after: ${point}`, { timeout: 180_000 }, async t => {
  const h = host();
  t.after(h.close);
  if (answers) await h.read("/answers");
  await h.read(`/arm/${encodeURIComponent(point)}`);
  const pushed = await h.push(zero, first);
  await h.quiet();
  // Whatever may still come: a late event, an alarm, a retry.
  await wait(later);
  const state = await h.quiet(), run = await h.read<string>(`/run/${landedRunId("app", "main", first)}`);
  const seen = { report: pushed.report, said: pushed.said, main: state.refs["refs/heads/main"], told: state.told, queue: state.queue, "main's run": run, "recorded as landed": await h.read(`/landed/${first}`), "queue's run": await h.read(`/run/${queueRunId("app", "main", first)}`) };
  t.diagnostic(JSON.stringify(seen, null, 1));
  assert.equal(state.refs["refs/heads/main"], first, "main has the commit");
  assert.match(pushed.report, /ok refs\/heads\/main/, "the pusher hears that it landed");
  assert.equal(run, "complete", "main's own run of it ran, which deploys it");
  assert.deepEqual(state.told.filter(line => line.startsWith("DEPLOYED")), [`DEPLOYED ${first.slice(0, 7)}`], "once");
});

for (const [kind, answers] of kinds) test(`in workerd, ${kind}; the whole host restarts right after main moved`, { timeout: 180_000 }, async t => {
  const h = host();
  t.after(h.close);
  if (answers) await h.read("/answers");
  await h.read("/arm/host");
  void h.push(zero, first).catch(() => undefined);
  for (let tries = 0; !(await h.read<State>("/state")).told.includes("held"); tries++) { assert.ok(tries < 200, "main moved"); await wait(100); }
  await h.restart();
  await h.quiet();
  await wait(later);
  const state = await h.quiet(), run = await h.read<string>(`/run/${landedRunId("app", "main", first)}`);
  t.diagnostic(JSON.stringify({ main: state.refs["refs/heads/main"], told: state.told, queue: state.queue, "main's run": run, "recorded as landed": await h.read(`/landed/${first}`) }, null, 1));
  assert.equal(state.refs["refs/heads/main"], first, "main has the commit");
  assert.equal(run, "complete", "main's own run of it ran, which deploys it");
});

test("in workerd, what heals it: the next landing", { timeout: 180_000, skip: !process.env.HEAL }, async t => {
  const h = host();
  t.after(h.close);
  await h.read(`/arm/${encodeURIComponent("main moved")}`);
  await h.push(zero, first);
  await h.quiet();
  // Git has nothing to send: main is there already. `ci push` asks about it with a push to itself.
  const again = await h.push(first, first).catch(error => ({ said: [String(error)], report: "" }));
  await wait(1000);
  const between = await h.read<string>(`/run/${landedRunId("app", "main", first)}`);
  const next = await h.push(first, second);
  const state = await h.quiet();
  t.diagnostic(JSON.stringify({ again, between, next: next.said, told: state.told, first: await h.read(`/run/${landedRunId("app", "main", first)}`), second: await h.read(`/run/${landedRunId("app", "main", second)}`) }, null, 1));
});
