// Events end to end on this machine: a signed POST reaches the Worker (workerd, via Miniflare),
// which routes it with no Container and starts a real Workflow with the event. The Workflow's
// project environment (deploy-credentials.ts runEnvironment) then runs the example's ci.ts
// through the CLI, as a host Container would, and its CI.on handler runs.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { realpath } from "node:fs/promises";
import { createRequire } from "node:module";
import test from "node:test";
import { signature } from "./event-ingest.ts";

const require = createRequire(import.meta.url);
const pluginPath = await realpath(new URL("../node_modules/@cloudflare/vite-plugin", import.meta.url));
const { Miniflare } = require(require.resolve("miniflare", { paths: [pluginPath] }));
const { build } = require(require.resolve("esbuild", { paths: [pluginPath] }));
const example = new URL("../../../examples/event-routing/", import.meta.url).pathname;
const cli = new URL("../../../node_modules/.bin/effect-ci", import.meta.url).pathname;

const worker = `
import { WorkflowEntrypoint } from "cloudflare:workers";
import { ingestEvent, isEventsRoute } from "./event-ingest.ts";
import { runEnvironment } from "./deploy-credentials.ts";

const remote = "https://0db135ec469e2f216fcea26426f29755.artifacts.cloudflare.net/git/acme-ci/app.git";
const head = "1".repeat(40);
const source = ${JSON.stringify(`import * as CI from "@effect-ci/ci"
export default CI.on({ Push: () => test, WorkersAlert: ({ worker }) => page(worker) })`)};
const ARTIFACTS = {
  get: async () => ({
    info: async () => ({ remote, defaultBranch: "main" }),
    log: async () => [{ hash: head }],
    readCommit: async () => ({ hash: head, treeHash: "root" }),
    readTree: async hash => hash === "root" ? [{ name: ".agents", type: "tree", hash: "agents" }] : [{ name: "ci.ts", type: "blob", hash: "file" }],
    readBlob: async () => ({ size: source.length, arrayBuffer: async () => new TextEncoder().encode(source).buffer }),
    [Symbol.dispose]() {},
  }),
};

export class Run extends WorkflowEntrypoint {
  async run(event, step) {
    // The project command's environment. The page handler declares no CLOUDFLARE_API_TOKEN, so it is not granted one.
    return step.do("project environment", () => runEnvironment(
      { CLOUDFLARE_TOKEN_ISSUER: "issuer", EFFECT_CI_DEPLOY_ACCOUNT_ID: "a".repeat(32), EFFECT_CI_DEPLOY_REFS: "refs/heads/main" },
      { instanceId: event.instanceId, ...(event.payload.ref ? { ref: event.payload.ref } : {}), event: event.payload.event, landed: false },
      () => { throw new Error("an event run minted a token"); }));
  }
}

export default {
  async fetch(request, env) {
    const path = new URL(request.url).pathname;
    if (isEventsRoute(path)) {
      const result = await ingestEvent(request, { ARTIFACTS, EFFECT_CI_ARTIFACTS_NAMESPACE: "acme-ci", EFFECT_CI_EVENTS_SECRET: "local-secret" }, env.RUN, async () => true,
        async () => ({ on: { default: ["Push", "WorkersAlert"] } }));
      return Response.json(result, { status: result.status === "started" ? 201 : result.status === "ignored" ? 202 : result.code });
    }
    const instance = await env.RUN.get(path.slice("/runs/".length));
    return Response.json(await instance.status());
  },
};
`;

const runtime = async () => {
  const output = await build({
    stdin: { contents: worker, resolveDir: new URL(".", import.meta.url).pathname, sourcefile: "events-probe.ts", loader: "ts" },
    bundle: true, write: false, format: "esm", target: "esnext", external: ["cloudflare:workers", "cloudflare:workflows", "node:*"],
  });
  return new Miniflare({ workers: [{ config: { name: "events-probe", compatibilityDate: "2026-10-07", compatibilityFlags: ["nodejs_compat"],
    manifest: { mainModule: "index.js", modules: { "index.js": { type: "esm", contents: output.outputFiles[0].text } } },
    exports: { Run: { type: "workflow", name: "events-probe-run" } },
    env: { RUN: { type: "workflow", name: "events-probe-run", worker: "events-probe", exportName: "Run" } },
  } }] });
};

const send = async (host: { dispatchFetch: (url: string, init?: RequestInit) => Promise<Response> }, body: object) => {
  const text = JSON.stringify(body);
  const response = await host.dispatchFetch("http://host.test/events/app",
    { method: "POST", body: text, headers: { "x-effect-ci-signature": await signature("local-secret", text) } });
  return { status: response.status, body: await response.json() as { status: string; instanceId?: string; reason?: string } };
};

test("a signed Workers alert runs the landed CI.on handler; an unhandled event starts nothing", async t => {
  const host = await runtime();
  t.after(() => host.dispose());

  const ignored = await send(host, { type: "flag_changed", flag: "new-checkout", enabled: true });
  assert.deepEqual(ignored, { status: 202, body: { status: "ignored", reason: "no FlagChanged handler in main's .agents/ci.ts" } });

  const started = await send(host, { type: "workers_alert", worker: "checkout-api", alert: "error rate above 5%", delivery: "alert-1" });
  assert.equal(started.status, 201);
  let status: { status: string; output?: Record<string, string> } = { status: "queued" };
  for (let attempt = 0; attempt < 100 && status.status !== "complete" && status.status !== "errored"; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 100));
    status = await (await host.dispatchFetch(`http://host.test/runs/${started.body.instanceId}`)).json() as typeof status;
  }
  assert.equal(status.status, "complete");
  const environment = status.output!;
  assert.deepEqual(Object.keys(environment).sort(), ["EFFECT_CI_EVENT", "EFFECT_CI_EVENT_PAYLOAD"], "no ref and no deploy token");

  // The run's Container would now run the project: the handler for WorkersAlert, and only it.
  const output = execFileSync(cli, ["run", "--format=text", "--force"], { cwd: example, encoding: "utf8",
    env: { PATH: process.env.PATH, HOME: process.env.HOME, ...environment } });
  assert.match(output, /paging for checkout-api/);
  assert.doesNotMatch(output, /✓ test/);
});
