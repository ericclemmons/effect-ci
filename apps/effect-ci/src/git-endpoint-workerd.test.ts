// The Git endpoint in workerd (Miniflare): a real Workflow streams its events
// through `instance.subscribe`, and the protected branch's merge queue is a real
// Durable Object. Artifacts is faked in the Worker. What a pusher reads, as it
// arrives: a push to main streams its run like a push to any other branch.
import assert from "node:assert/strict";
import { realpath } from "node:fs/promises";
import { createRequire } from "node:module";
import test from "node:test";
import { pkt, readPkts } from "./git-endpoint.ts";

const require = createRequire(import.meta.url);
const pluginPath = await realpath(new URL("../node_modules/@cloudflare/vite-plugin", import.meta.url));
const { Miniflare } = require(require.resolve("miniflare", { paths: [pluginPath] }));
const { build } = require(require.resolve("esbuild", { paths: [pluginPath] }));

const worker = `
import { DurableObject, WorkflowEntrypoint } from "cloudflare:workers";
import { gitEndpoint } from "./git-endpoint.ts";
import { BranchQueue } from "./merge-queue.ts";
import { approverProblem, ciChangeRequest } from "./ci-change.ts";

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
    revokeToken: async () => true,
    [Symbol.dispose]() {},
  }),
};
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
    // A commit starting with "f" changed CI: the host program's gate (standalone-program.ts),
    // asking until someone other than the pusher approves.
    if (event.payload.queue && event.payload.revision.startsWith("f")) {
      const change = { base: event.payload.queue.base, paths: [".agents/ci.ts"], removed: ["lint"], added: [],
        ...(event.payload.queue.pushedBy ? { pushedBy: event.payload.queue.pushedBy } : {}) };
      const request = ciChangeRequest(change);
      for (let attempt = 1; ; attempt++) {
        const id = attempt === 1 ? request.id : request.id + "-" + attempt;
        await step.do("approval:request:" + id, async () => ({ approval: { requestId: id, stepId: id, title: request.title,
          summary: request.summary, path: "runs/" + event.instanceId + "/approvals/" + id } }));
        const answer = await step.waitForEvent("approval:" + id, { type: "approval-" + id, timeout: "1 minute" });
        if (answer.payload.decision !== "approved") throw new Error("CI change rejected");
        const problem = approverProblem(change, answer.payload);
        if (!problem) break;
        await step.do("refused " + id, async () => ({ stdout: "CI change: " + problem + "; asking again" }));
      }
    }
    if (!event.payload.revision.startsWith("d")) return { seen, queue: event.payload.queue };
    await step.do("approval:request:deploy", async () => ({ approval: { requestId: "deploy-request", stepId: "deploy", title: "Ship it?",
      summary: "Lint and build passed.", path: "runs/" + event.instanceId + "/approvals/deploy-request" } }));
    const answer = await step.waitForEvent("approval:deploy", { type: "approval-deploy-request", timeout: "1 minute" });
    await step.do("deploy", async () => ({ stdout: "deploy " + answer.payload.decision }));
  }
}

export class Queue extends DurableObject {
  #queue;
  #open(repo, branch) {
    return this.#queue ??= new BranchQueue({ environment: environment(this.env), workflow: this.env.RUN, repo, branch },
      { load: () => this.ctx.storage.get("state"), save: state => this.ctx.storage.put("state", state) });
  }
  enqueue(repo, branch, push) { return this.#open(repo, branch).enqueue(push); }
  poll(repo, branch, id, seen) { return this.#open(repo, branch).poll(id, seen); }
}

export default {
  async fetch(request, env) {
    const run = new URL(request.url).pathname.match(/^\\/runs\\/([^/]+)\\/status$/);
    if (run) return Response.json(await (await env.RUN.get(run[1])).status().catch(() => ({ status: "missing" })));
    const approval = new URL(request.url).pathname.match(/^\\/runs\\/([^/]+)\\/approvals\\/([^/]+)$/);
    if (approval && request.method === "POST") {
      const { decision } = await request.json();
      // As the host's approval route: the approver is the Access sign-in, when there is one.
      const actor = request.headers.get("cf-access-authenticated-user-email");
      await (await env.RUN.get(approval[1])).sendEvent({ type: "approval-" + approval[2], payload: { decision, ...(actor ? { actor } : {}) } });
      return Response.json({ decision });
    }
    const pusher = request.headers.get("x-test-pusher");
    return gitEndpoint(request, {
      ...(pusher ? { pusher } : {}),
      environment: environment(env),
      workflow: env.RUN,
      runUrl: id => "https://host.invalid/runs/" + id,
      queue: (repo, branch) => {
        const stub = env.QUEUE.getByName(repo + "\\n" + branch);
        return { enqueue: push => stub.enqueue(repo, branch, push), poll: (id, seen) => stub.poll(repo, branch, id, seen) };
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
  onLine?: (text: string) => void, pusher?: string) => {
  const zero = "0".repeat(40);
  const command = pkt(`${zero} ${after} ${ref}\0 report-status side-band-64k quiet object-format=sha1 agent=git/2.50\n`);
  const body = new Uint8Array([...command, ...new TextEncoder().encode("0000PACK")]);
  const started = Date.now();
  const response = await host.dispatchFetch("https://host.invalid/git/app.git/git-receive-pack",
    { method: "POST", body, ...(pusher ? { headers: { "x-test-pusher": pusher } } : {}) });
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
      if (packet[0] === 1) report = new Uint8Array([...report, ...packet.subarray(1)]);
    }
  }
  return { lines, report: readPkts(report).lines.map(line => new TextDecoder().decode(line).trimEnd()), took: Date.now() - started };
};

test("in workerd, a push to protected main streams each check as it ends, like a push to a branch", { timeout: 60_000 }, async t => {
  const host = await runtime();
  t.after(() => host.dispose());
  for (const [ref, after] of [["refs/heads/feature", "a".repeat(40)], ["refs/heads/main", "c".repeat(40)]] as const) {
    const { lines, report, took } = await push(host, ref, after);
    const shown = lines.map(line => `${String(line.at).padStart(5)}ms ${line.text}`).join("\n");
    assert.deepEqual(report, ["unpack ok", `ok ${ref}`], shown);
    // Each check's output arrives while the run still goes, not all at the end.
    const checks = lines.filter(line => / passed on /.test(line.text));
    assert.equal(checks.length, 4, shown);
    assert.ok(checks[0]!.at < took - 600, `the first check's output waited for the end of the run:\n${shown}`);
  }
});

test("in workerd, a run that waits for approval streams the request; its answer resumes the run and the push sees it end", { timeout: 60_000 }, async t => {
  const host = await runtime();
  t.after(() => host.dispose());
  const answered: Promise<Response>[] = [];
  const { lines, report } = await push(host, "refs/heads/release", "d".repeat(40), text => {
    const marker = text.match(/^effect-ci: ::effect-ci-push-approval::(\{.*\})$/)?.[1];
    if (marker) answered.push(host.dispatchFetch(JSON.parse(marker).url, { method: "POST", body: JSON.stringify({ decision: "approved" }) }));
  });
  const shown = lines.map(line => line.text).join("\n");
  assert.deepEqual(report, ["unpack ok", "ok refs/heads/release"], shown);
  assert.equal(answered.length, 1, shown);
  assert.equal((await answered[0]!).status, 200);
  const id = shown.match(/runs\/([\w-]+)/)![1];
  assert.ok(shown.includes([
    "effect-ci: ⏸ Approval requested: Ship it?",
    "effect-ci:   Lint and build passed.",
    `effect-ci:   Run: https://host.invalid/runs/${id}`,
    `effect-ci:   Answer: POST {"decision":"approved"} or {"decision":"rejected"} to https://host.invalid/runs/${id}/approvals/deploy-request`,
  ].join("\n")), shown);
  assert.match(shown, /effect-ci: deploy approved\neffect-ci: ✓ release d{7}: checks passed$/, shown);
});

test("in workerd, main's queue checks a commit as a MergeQueue event, lands it, then starts main's own Push run", { timeout: 60_000 }, async t => {
  const host = await runtime();
  t.after(() => host.dispose());
  const after = "e".repeat(40);
  const { lines, report } = await push(host, "refs/heads/main", after);
  const shown = lines.map(line => line.text).join("\n");
  assert.deepEqual(report, ["unpack ok", "ok refs/heads/main"], shown);
  assert.match(shown, new RegExp(`effect-ci: MergeQueue into main on refs/effect-ci/queue/main/${after}`), shown);
  assert.doesNotMatch(shown, /Push on refs\/heads\/main/, "nothing ran as main before it landed");
  const landed = `artifacts-app-${after}-main`;
  let status: { status: string; output?: { seen?: string } } = { status: "missing" };
  for (let tries = 0; tries < 100 && status.status !== "complete"; tries++) {
    status = await (await host.dispatchFetch(`https://host.invalid/runs/${landed}/status`)).json() as typeof status;
    if (status.status !== "complete") await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.equal(status.status, "complete", JSON.stringify(status));
  assert.equal(status.output?.seen, "Push on refs/heads/main");
});

test("in workerd, a queued CI change: the pusher's own approval doesn't count, someone else's lands it", { timeout: 60_000 }, async t => {
  const host = await runtime();
  t.after(() => host.dispose());
  const after = "f".repeat(40);
  const answers: Array<Promise<Response>> = [];
  const approvers = ["agent@example.com", "eric@example.com"];
  const { lines, report } = await push(host, "refs/heads/main", after, text => {
    const marker = text.match(/^effect-ci: ::effect-ci-push-approval::(\{.*\})$/)?.[1];
    const actor = approvers[answers.length];
    if (marker && actor) answers.push(host.dispatchFetch(JSON.parse(marker).url, { method: "POST",
      headers: { "cf-access-authenticated-user-email": actor }, body: JSON.stringify({ decision: "approved" }) }));
  }, "agent@example.com");
  const shown = lines.map(line => line.text).join("\n");
  assert.deepEqual(report, ["unpack ok", "ok refs/heads/main"], shown);
  assert.equal(answers.length, 2, shown);
  for (const answer of answers) assert.equal((await answer).status, 200);
  assert.ok(shown.includes([
    "effect-ci: ⏸ Approval requested: CI changed: land on main?",
    "effect-ci:   changed: .agents/ci.ts",
    "effect-ci:   removed check: lint",
    "effect-ci:   Approve as someone other than agent@example.com.",
  ].join("\n")), shown);
  assert.match(shown, /CI change: agent@example\.com pushed this commit and can't approve its CI change; asking again/, shown);
  // The queue run carried who pushed it and what it was stacked on.
  const status = await (await host.dispatchFetch(`https://host.invalid/runs/artifacts-app-${after}/status`)).json() as
    { output?: { queue?: { base: string; onto?: string; pushedBy?: string } } };
  assert.deepEqual(status.output?.queue, { base: "main", onto: "0".repeat(40), pushedBy: "agent@example.com" });
});
