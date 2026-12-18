// Hosted one-tap approvals in workerd (Miniflare): a real Workflow waits for
// approval as github-cloudflare's handler does, the host's `approvalRequested`
// hook mints the links into the ApprovalStore Durable Object and pushes them to
// ntfy (a local server here), and a POST to the Approve link resumes the run.
import assert from "node:assert/strict";
import { realpath } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createRequire } from "node:module";
import test from "node:test";

const require = createRequire(import.meta.url);
const pluginPath = await realpath(new URL("../node_modules/@cloudflare/vite-plugin", import.meta.url));
const { Miniflare } = require(require.resolve("miniflare", { paths: [pluginPath] }));
const { build } = require(require.resolve("esbuild", { paths: [pluginPath] }));

const worker = `
import { WorkflowEntrypoint } from "cloudflare:workers";
import { answerApprovalLink, sendApprovalLinks } from "./approval-links.ts";
import { approvalEventType } from "@effect-ci/github-cloudflare";
export { ApprovalStore } from "./approval-links.ts";

const request = { requestId: "approve-from-phone:deploy:1", workflowId: "approve-from-phone", stepId: "deploy",
  title: "Ship it?", summary: "The preview is up.", key: "002496100abe0232" };

export class Run extends WorkflowEntrypoint {
  async run(event, step) {
    await sendApprovalLinks({ environment: this.env, exports: this.ctx.exports, instanceId: event.instanceId, step, name: "deploy:1", request });
    const answer = await step.waitForEvent("approval:deploy:1", { type: approvalEventType(request.requestId), timeout: "1 minute" });
    return answer.payload;
  }
}

export default {
  async fetch(incoming, env, ctx) {
    const url = new URL(incoming.url);
    if (url.pathname === "/start") {
      const instance = await env.RUN.create();
      return Response.json({ id: instance.id });
    }
    if (url.pathname.startsWith("/status/")) return Response.json(await (await env.RUN.get(url.pathname.slice(8))).status());
    if (url.pathname.startsWith("/approvals/")) return answerApprovalLink(incoming, env, ctx.exports, env.RUN);
    return new Response("Not found", { status: 404 });
  },
};
`;

const until = async <T>(read: () => Promise<T | undefined>): Promise<T> => {
  for (let tries = 0; tries < 200; tries++) {
    const value = await read();
    if (value !== undefined) return value;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error(`timed out: ${JSON.stringify(await read().catch(String))}`);
};

test("in workerd, a hosted run's ntfy Approve link resumes it once; a preview, a replay and the other button don't", { timeout: 60_000 }, async t => {
  const pushes: Array<{ topic: string; title: string; actions: Array<{ label: string; url: string; method: string }> }> = [];
  const ntfy = createServer((message, response) => {
    let body = "";
    message.on("data", chunk => { body += chunk; });
    message.on("end", () => { pushes.push(JSON.parse(body)); response.end("{}"); });
  });
  await new Promise<void>(resolve => ntfy.listen(0, "127.0.0.1", resolve));
  t.after(() => ntfy.close());

  const output = await build({
    stdin: { contents: worker, resolveDir: new URL(".", import.meta.url).pathname, sourcefile: "approval-links-probe.ts", loader: "ts" },
    bundle: true, write: false, format: "esm", target: "esnext", platform: "neutral", conditions: ["workerd", "import"],
    external: ["cloudflare:workers", "cloudflare:workflows", "node:*"],
  });
  const host = new Miniflare({ workers: [{ config: { name: "approval-links-probe", compatibilityDate: "2026-10-07", compatibilityFlags: ["nodejs_compat"],
    manifest: { mainModule: "index.js", modules: { "index.js": { type: "esm", contents: output.outputFiles[0].text } } },
    exports: { Run: { type: "workflow", name: "approval-links-probe-run" }, ApprovalStore: { type: "durable-object", storage: "sqlite" } },
    env: {
      RUN: { type: "workflow", name: "approval-links-probe-run", worker: "approval-links-probe", exportName: "Run" },
      EFFECT_CI_APPROVAL_LINK_KEY: { type: "text", value: "test-signing-key" },
      EFFECT_CI_PUBLIC_URL: { type: "text", value: "https://host.invalid" },
      NTFY_TOPIC: { type: "text", value: "deploys-5f3a9c1e7b2d" },
      NTFY_SERVER: { type: "text", value: `http://127.0.0.1:${(ntfy.address() as AddressInfo).port}` },
    },
  } }] });
  t.after(() => host.dispose());

  const { id } = await (await host.dispatchFetch("https://host.invalid/start")).json() as { id: string };
  const push = await until(async () => pushes[0]);
  assert.equal(push.topic, "deploys-5f3a9c1e7b2d");
  assert.equal(push.title, "⏸ approve-from-phone: Ship it?");
  const [approve, reject] = push.actions;
  assert.deepEqual([approve!.label, approve!.method, reject!.label], ["Approve", "POST", "Reject"]);
  assert.match(approve!.url, /^https:\/\/host\.invalid\/approvals\/[\w-]+\.[\w-]+\?via=ntfy$/);

  const preview = await host.dispatchFetch(approve!.url);
  assert.equal(preview.status, 200);
  assert.match(await preview.text(), /<h1>Ship it\?<\/h1>/);
  assert.notEqual(((await (await host.dispatchFetch(`https://host.invalid/status/${id}`)).json()) as { status: string }).status, "complete");

  const tap = await host.dispatchFetch(approve!.url, { method: "POST" });
  assert.equal(tap.status, 200, await tap.clone().text());
  const done = await until(async () => {
    const status = await (await host.dispatchFetch(`https://host.invalid/status/${id}`)).json() as { status: string; output?: unknown };
    return status.status === "complete" ? status : undefined;
  });
  assert.deepEqual(done.output, { decision: "approved", actor: "ntfy" });

  assert.equal((await host.dispatchFetch(approve!.url, { method: "POST" })).status, 410);
  assert.equal((await host.dispatchFetch(reject!.url, { method: "POST" })).status, 410);
  assert.equal(pushes.length, 1);
});
