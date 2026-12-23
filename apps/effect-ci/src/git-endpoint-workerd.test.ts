// The Git endpoint in workerd (Miniflare): a real Workflow streams its events
// through `instance.subscribe`, and the protected branch's merge queue is a real
// Durable Object. Artifacts is faked in the Worker. What a pusher reads, as it
// arrives: a push to main streams its run like a push to any other branch.
import assert from "node:assert/strict";
import { realpath } from "node:fs/promises";
import { createRequire } from "node:module";
import test from "node:test";
import { landedRunId } from "./artifacts-push.ts";
import { pkt, readPkts } from "./git-endpoint.ts";

const require = createRequire(import.meta.url);
const pluginPath = await realpath(new URL("../node_modules/@cloudflare/vite-plugin", import.meta.url));
const { Miniflare } = require(require.resolve("miniflare", { paths: [pluginPath] }));
const { build } = require(require.resolve("esbuild", { paths: [pluginPath] }));

const worker = `
import { DurableObject, RpcTarget, WorkerEntrypoint, WorkflowEntrypoint } from "cloudflare:workers";
import { gitEndpoint } from "./git-endpoint.ts";
import { BranchQueue } from "./merge-queue.ts";
import { timedCalls } from "./timed-calls.ts";

// As the host times them (standalone-worker.ts), over the real bindings.
const named = new Set();
const calls = { time: (where, name, work) => { named.add(name); return work(); }, log() {} };
const timed = env => ({ environment: { ...env, ARTIFACTS: timedCalls(calls, "artifacts", ARTIFACTS, { get: "artifacts" }) },
  workflow: timedCalls(calls, "workflow", env.RUN, { get: "workflow" }) });

const zero = "0".repeat(40);
const remote = "https://0db135ec469e2f216fcea26426f29755.artifacts.cloudflare.net/git/acme-ci/app.git";
// Artifacts: refs move by compare-and-swap; every commit is a root commit.
const refs = new Map();
const ARTIFACTS = {
  create: async () => ({}),
  get: async () => ({
    info: async () => ({ remote, defaultBranch: "main" }),
    log: async ({ ref }) => { const hash = refs.get(ref) ?? refs.get("refs/heads/" + ref); return hash ? [{ hash }] : []; },
    readCommit: async hash => ({ hash, parents: [], treeHash: "f".repeat(40), message: "", author: { name: "a", email: "a@example.invalid" }, authoredAt: 1, committedAt: 1 }),
    readTree: async () => [],
    createToken: async () => ({ plaintext: "token" }),
    [Symbol.dispose]() {},
  }),
};
// A real binding answers with a handle over RPC, which is not a plain object.
class Handle extends RpcTarget {
  async info() { return { remote, defaultBranch: "main" }; }
  async createToken() { return { plaintext: "token" }; }
  async readCommit(hash) { return { hash }; }
}
export class Binding extends WorkerEntrypoint { get() { return new Handle(); } }
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  if (!String(url).startsWith(remote)) return realFetch(url, init);
  const body = new Uint8Array(await new Response(init.body).arrayBuffer());
  const lines = [];
  for (let offset = 0; offset + 4 <= body.length;) {
    const length = parseInt(new TextDecoder().decode(body.subarray(offset, offset + 4)), 16);
    if (!length) break;
    lines.push(new TextDecoder().decode(body.subarray(offset + 4, offset + length)).split("\\0")[0].trim());
    offset += length;
  }
  const line = text => { const bytes = new TextEncoder().encode(text); return (bytes.length + 4).toString(16).padStart(4, "0") + text; };
  const answers = lines.map(command => {
    const [before, after, ref] = command.split(" ");
    if ((refs.get(ref) ?? zero) !== before) return line("ng " + ref + " stale ref\\n");
    if (after === zero) refs.delete(ref); else refs.set(ref, after);
    return line("ok " + ref + "\\n");
  });
  return new Response(line("unpack ok\\n") + answers.join("") + "0000");
};
const environment = env => ({ ARTIFACTS, EFFECT_CI_ARTIFACTS_NAMESPACE: "acme-ci", ...env });

// A run: four checks, each a step that prints when it ends. A commit starting with
// "d" then asks to deploy, as github-cloudflare's approval handler does.
export class Run extends WorkflowEntrypoint {
  async run(event, step) {
    for (let n = 1; n <= 4; n++)
      await step.do("check " + n, async () => { await new Promise(resolve => setTimeout(resolve, 400)); return { stdout: "check " + n + " passed on " + event.payload.revision.slice(0, 7) }; });
    // What the project's commands would read as their event (deploy-credentials.ts runEnvironment).
    const seen = event.payload.queue ? "MergeQueue into " + event.payload.queue.base + " on " + event.payload.ref : "Push on " + event.payload.ref;
    await step.do("event", async () => ({ stdout: seen }));
    if (!event.payload.revision.startsWith("d")) return { seen };
    await step.do("approval:request:deploy", async () => ({ approval: { requestId: "deploy-request", stepId: "deploy", title: "Ship it?",
      summary: "Lint and build passed.", path: "runs/" + event.instanceId + "/approvals/deploy-request",
      detailsUrl: "https://dash.cloudflare.com/?to=/:account/workers/workflows/my-host/instance/" + event.instanceId } }));
    const answer = await step.waitForEvent("approval:deploy", { type: "approval-deploy-request", timeout: "1 minute" });
    await step.do("deploy", async () => ({ stdout: "deploy " + answer.payload.decision }));
  }
}

export class Queue extends DurableObject {
  #queue;
  #open(repo, branch) {
    return this.#queue ??= new BranchQueue({ ...timed(environment(this.env)), repo, branch },
      { load: () => this.ctx.storage.get("state"), save: state => this.ctx.storage.put("state", state) });
  }
  enqueue(repo, branch, push) { return this.#open(repo, branch).enqueue(push); }
  poll(repo, branch, id, seen, wait) { return this.#open(repo, branch).poll(id, seen, wait); }
}

export default {
  async fetch(request, env, context) {
    if (new URL(request.url).pathname === "/handle") {
      const asked = [], binding = timedCalls({ time: (where, name, work) => { asked.push(name); return work(); } }, "artifacts", context.exports.Binding, { get: "artifacts" });
      using artifacts = await binding.get("app");
      const [info, token, commit] = await Promise.all([artifacts.info(), artifacts.createToken("write", 60), artifacts.readCommit("c")]);
      return Response.json({ asked, info, token, commit });
    }
    if (new URL(request.url).pathname === "/calls") return Response.json([...named]);
    if (new URL(request.url).pathname === "/refs") return Response.json(Object.fromEntries(refs));
    const run = new URL(request.url).pathname.match(/^\\/runs\\/([^/]+)\\/status$/);
    if (run) return Response.json(await (await env.RUN.get(run[1])).status().catch(() => ({ status: "missing" })));
    const approval = new URL(request.url).pathname.match(/^\\/runs\\/([^/]+)\\/approvals\\/deploy-request$/);
    if (approval && request.method === "POST") {
      const { decision } = await request.json();
      await (await env.RUN.get(approval[1])).sendEvent({ type: "approval-deploy-request", payload: { decision } });
      return Response.json({ decision });
    }
    return gitEndpoint(request, {
      calls, ...timed(environment(env)),
      runUrl: id => "https://host.invalid/runs/" + id,
      queue: (repo, branch) => {
        const stub = env.QUEUE.getByName(repo + "\\n" + branch);
        return { enqueue: push => stub.enqueue(repo, branch, push), poll: (id, seen, wait) => stub.poll(repo, branch, id, seen, wait) };
      },
      // The host's /runs/<id>/events: the run's events, as they happen.
      events: async (id, cursor) => {
        const subscription = await (await env.RUN.get(id)).subscribe(cursor === undefined ? undefined : { cursor });
        return new Response(new ReadableStream({
          async pull(controller) {
            const event = await subscription.next();
            if (event.done) { controller.close(); subscription[Symbol.dispose](); return; }
            controller.enqueue(new TextEncoder().encode(JSON.stringify(event.value) + "\\n"));
          },
          cancel() { subscription[Symbol.dispose](); },
        }));
      },
      pollMs: 100,
    });
  },
};
`;

const runtime = async () => {
  const output = await build({
    stdin: { contents: worker, resolveDir: new URL(".", import.meta.url).pathname, sourcefile: "git-endpoint-probe.ts", loader: "ts" },
    bundle: true, write: false, format: "esm", target: "esnext", external: ["cloudflare:workers", "cloudflare:workflows", "node:*"],
  });
  return new Miniflare({ workers: [{ config: { name: "git-endpoint-probe", compatibilityDate: "2026-10-07", compatibilityFlags: ["nodejs_compat"],
    manifest: { mainModule: "index.js", modules: { "index.js": { type: "esm", contents: output.outputFiles[0].text } } },
    exports: { Run: { type: "workflow", name: "git-endpoint-probe-run" }, Queue: { type: "durable-object", storage: "sqlite" } },
    env: { RUN: { type: "workflow", name: "git-endpoint-probe-run", worker: "git-endpoint-probe", exportName: "Run" }, QUEUE: { type: "durable-object", worker: "git-endpoint-probe", exportName: "Queue" } },
  } }] });
};

/** `git push` of one ref, side-band on: each progress line with when it arrived, and the report. */
const push = async (host: { dispatchFetch: (url: string, init: RequestInit) => Promise<Response> }, ref: string, after: string,
  onLine?: (text: string) => void, headers: Record<string, string> = {}, leaveAt?: RegExp) => {
  const zero = "0".repeat(40);
  const command = pkt(`${zero} ${after} ${ref}\0 report-status side-band-64k${headers["effect-ci-calls"] ? "" : " quiet"} object-format=sha1 agent=git/2.50\n`);
  const body = new Uint8Array([...command, ...new TextEncoder().encode("0000PACK")]);
  const started = Date.now();
  const response = await host.dispatchFetch("https://host.invalid/git/app.git/git-receive-pack", { method: "POST", body, headers });
  const reader = response.body!.getReader();
  const lines: Array<{ at: number; text: string }> = [];
  let pending = new Uint8Array(), report = new Uint8Array();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    pending = new Uint8Array([...pending, ...value]);
    const { lines: packets, end } = readPkts(pending);
    pending = pending.slice(end);
    for (const packet of packets) {
      if (packet[0] === 2) for (const text of new TextDecoder().decode(packet.subarray(1)).trimEnd().split("\n")) { lines.push({ at: Date.now() - started, text }); onLine?.(text); }
      if (leaveAt && lines.some(line => leaveAt.test(line.text))) { await reader.cancel(); return { lines, report: [], took: Date.now() - started }; }
      if (packet[0] === 1) report = new Uint8Array([...report, ...packet.subarray(1)]);
    }
  }
  return { lines, report: readPkts(report).lines.map(line => new TextDecoder().decode(line).trimEnd()), took: Date.now() - started };
};

test("in workerd, the calls on a repository's handle have names, its many object reads none", { timeout: 60_000 }, async t => {
  const host = await runtime();
  t.after(() => host.dispose());
  assert.deepEqual(await (await host.dispatchFetch("https://host.invalid/handle", {})).json(), {
    asked: ["artifacts.get", "artifacts.info", "artifacts.createToken"],
    info: { remote: "https://0db135ec469e2f216fcea26426f29755.artifacts.cloudflare.net/git/acme-ci/app.git", defaultBranch: "main" },
    token: { plaintext: "token" }, commit: { hash: "c" },
  });
});

test("in workerd, a push to protected main streams each check as it ends, like a push to a branch", { timeout: 60_000 }, async t => {
  const host = await runtime();
  t.after(() => host.dispose());
  for (const [ref, after] of [["refs/heads/feature", "a".repeat(40)], ["refs/heads/main", "c".repeat(40)]] as const) {
    const { lines, report, took } = await push(host, ref, after);
    const shown = lines.map(line => `${String(line.at).padStart(5)}ms ${line.text}`).join("\n");
    assert.deepEqual(report, ["unpack ok", `ok ${ref}`], shown);
    // Each check's output arrives while the run still goes, not all at the end.
    // main lands first, then the push follows main's own run: 4 checks each.
    const checks = lines.filter(line => / passed on /.test(line.text));
    assert.equal(checks.length, ref === "refs/heads/main" ? 8 : 4, shown);
    assert.ok(checks[0]!.at < took - 600, `the first check's output waited for the end of the run:\n${shown}`);
  }
  const named = await (await host.dispatchFetch("https://host.invalid/calls", {})).json() as string[];
  for (const name of ["artifacts.info", "artifacts.createToken", "fetch git-receive-pack", "queue.enqueue", "startArtifactsBranchRun", "workflow.create", "workflow.status"])
    assert.ok(named.includes(name), `${name} has no time: ${named.join(", ")}`);
});

test("in workerd, a pusher who leaves while a branch's checks run: the commit is stored, and its run completes", { timeout: 60_000 }, async t => {
  const host = await runtime();
  t.after(() => host.dispose());
  const after = "b".repeat(40);
  const { lines } = await push(host, "refs/heads/feature", after, undefined, {}, /check 1 passed/);
  const id = lines.map(line => line.text).join("\n").match(/runs\/([\w-]+)/)![1];
  const read = async <A>(path: string) => await (await host.dispatchFetch(`https://host.invalid${path}`, {})).json() as A;
  assert.equal((await read<{ status: string }>(`/runs/${id}/status`)).status, "running", "it left before the end");
  assert.equal((await read<Record<string, string>>("/refs"))["refs/heads/feature"], after);
  let status = "running";
  for (let tries = 0; tries < 100 && status !== "complete"; tries++) {
    status = (await read<{ status: string }>(`/runs/${id}/status`)).status;
    if (status !== "complete") await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.equal(status, "complete");
});

test("in workerd, a run that waits for approval streams the request; its answer resumes the run and the push sees it end", { timeout: 60_000 }, async t => {
  const host = await runtime();
  t.after(() => host.dispose());
  const answered: Promise<Response>[] = [];
  const { lines, report } = await push(host, "refs/heads/release", "d".repeat(40), text => {
    const marker = text.match(/^effect-ci: ::effect-ci-push-approval::(\{.*\})$/)?.[1];
    if (marker) answered.push(host.dispatchFetch(JSON.parse(marker).url, { method: "POST", body: JSON.stringify({ decision: "approved" }) }));
  }, { "effect-ci-calls": "1" }); // As `ci push` in a terminal: only it gets the line for machines.
  const shown = lines.map(line => line.text).join("\n");
  assert.deepEqual(report, ["unpack ok", "ok refs/heads/release"], shown);
  assert.equal(answered.length, 1, shown);
  assert.equal((await answered[0]!).status, 200);
  const id = shown.match(/runs\/([\w-]+)/)![1];
  assert.ok(shown.includes([
    "effect-ci: ⏸ Approval requested: Ship it?",
    "effect-ci:   Lint and build passed.",
    `effect-ci:   View on Cloudflare: https://dash.cloudflare.com/?to=/:account/workers/workflows/my-host/instance/${id}`,
    "effect-ci: ::effect-ci-push-approval::{",
  ].join("\n")), shown);
  assert.match(shown, /effect-ci: deploy approved\neffect-ci: ✓ release d{7}: checks passed\neffect-ci: CI [\d.]+ s · ci profile \S+$/, shown);
});

test("in workerd, main's queue checks a commit as a MergeQueue event, lands it, then starts main's own Push run", { timeout: 60_000 }, async t => {
  const host = await runtime();
  t.after(() => host.dispose());
  const after = "e".repeat(40);
  const { lines, report } = await push(host, "refs/heads/main", after);
  const shown = lines.map(line => line.text).join("\n");
  assert.deepEqual(report, ["unpack ok", "ok refs/heads/main"], shown);
  assert.match(shown, new RegExp(`effect-ci: MergeQueue into main on refs/effect-ci/queue/main/${after}`), shown);
  const landing = shown.indexOf(`✓ main → ${after.slice(0, 7)}`);
  assert.ok(landing > 0, shown);
  assert.doesNotMatch(shown.slice(0, landing), /Push on refs\/heads\/main/, "nothing ran as main before it landed");
  // Then the push follows main's own run, so what only runs on main (a deploy, its approvals) shows here.
  assert.match(shown.slice(landing), new RegExp(`Push on refs/heads/main\neffect-ci: ✓ ${after.slice(0, 7)} on main: checks passed\neffect-ci: CI [\\d.]+ s · ci profile \\S+$`), shown);
  const landed = landedRunId("app", "main", after);
  let status: { status: string; output?: { seen?: string } } = { status: "missing" };
  for (let tries = 0; tries < 100 && status.status !== "complete"; tries++) {
    status = await (await host.dispatchFetch(`https://host.invalid/runs/${landed}/status`)).json() as typeof status;
    if (status.status !== "complete") await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.equal(status.status, "complete", JSON.stringify(status));
  assert.equal(status.output?.seen, "Push on refs/heads/main");
});
