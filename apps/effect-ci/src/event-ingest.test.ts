import assert from "node:assert/strict";
import test from "node:test";
import { handles, ingestEvent, signature, verifySignature } from "./event-ingest.ts";
import { runEnvironment } from "./deploy-credentials.ts";
import { reuseNamespacesOf } from "./check-receipts.ts";

const remote = "https://0db135ec469e2f216fcea26426f29755.artifacts.cloudflare.net/git/acme-ci/app.git";
const head = "1".repeat(40);
const secret = "test-events-secret";

const ciTs = `import * as CI from "@effect-ci/ci"
import * as Effect from "effect/Effect"
import { checks, announce } from "./ci/actions.ts"

export default CI.on({
  Push: () => checks,
  FlagChanged: ({ flag, enabled }) => enabled ? announce(flag) : Effect.void,
})
`;

/** An Artifacts repository whose default branch head holds `ci.ts`. */
const repository = (source: string) => {
  const ARTIFACTS = {
    get: async (name: string) => {
      if (name !== "app") throw new Error("not found");
      return {
        info: async () => ({ remote, defaultBranch: "main" }),
        log: async () => [{ hash: head }],
        readCommit: async () => ({ hash: head, treeHash: "root" }),
        readTree: async (hash: string) => hash === "root" ? [{ name: ".agents", type: "tree", hash: "agents" }] : [{ name: "ci.ts", type: "blob", hash: "file" }],
        readBlob: async () => ({ size: source.length, arrayBuffer: async () => new TextEncoder().encode(source).buffer }),
        [Symbol.dispose]() {},
      };
    },
  } as unknown as Artifacts;
  return { ARTIFACTS, EFFECT_CI_ARTIFACTS_NAMESPACE: "acme-ci", EFFECT_CI_EVENTS_SECRET: secret };
};

const runs = () => {
  const created: Array<{ id: string; params: unknown }> = [];
  const ids = new Set<string>();
  const workflow = {
    create: async (options: { id: string; params: unknown }) => {
      if (ids.has(options.id)) throw new Error("exists");
      ids.add(options.id); created.push(options);
    },
    get: async (id: string) => { if (!ids.has(id)) throw new Error("missing"); return {}; },
  } as unknown as Workflow;
  return { created, workflow };
};

const post = async (body: object, sign = secret, headers: Record<string, string> = {}) => {
  const text = JSON.stringify(body);
  return new Request("https://host.example/events/app", { method: "POST", body: text,
    headers: { "x-effect-ci-signature": await signature(sign, text), ...headers } });
};
const landed = async () => true;
// The landed head's manifest (plan-manifest.ts), as the isolate reports it for ciTs.
const routes = async (repo: string, revision: string) => repo === "app" && revision === head ? { on: { default: ["Push", "FlagChanged"] } } : { refused: "it imports zod, which the sandbox doesn't have" };

test("an event goes only to a CI.on handler written for it, never to a catch-all CI.workflow", () => {
  assert.equal(handles({ default: ["Push", "FlagChanged"] }, "FlagChanged"), true);
  assert.equal(handles({ default: ["Push", "FlagChanged"] }, "WorkersAlert"), false);
  assert.equal(handles({ default: "all" }, "FlagChanged"), false);
});

test("a signature is HMAC-SHA256 of '<t>.<body>' and expires after 5 minutes", async () => {
  const header = await signature(secret, "{}", 1_000_000_000);
  assert.equal(await verifySignature(secret, header, "{}", 1_000_000_000), true);
  assert.equal(await verifySignature(secret, header, "{ }", 1_000_000_000), false);
  assert.equal(await verifySignature("other", header, "{}", 1_000_000_000), false);
  assert.equal(await verifySignature(secret, header, "{}", 1_000_000_000 + 301_000), false);
  assert.equal(await verifySignature(secret, null, "{}"), false);
});

test("a handled event starts one run of the landed head, with the event and no ref; a retry is the same run", async () => {
  const { created, workflow } = runs();
  const environment = repository(ciTs);
  const body = { type: "flag_changed", flag: "new-checkout", enabled: true };
  const first = await ingestEvent(await post(body, secret, { "x-effect-ci-delivery": "d1" }), environment, workflow, landed, routes);
  const retry = await ingestEvent(await post(body, secret, { "x-effect-ci-delivery": "d1" }), environment, workflow, landed, routes);
  const next = await ingestEvent(await post(body, secret, { "x-effect-ci-delivery": "d2" }), environment, workflow, landed, routes);
  assert.equal(first.status, "started");
  assert.deepEqual(retry, first);
  assert.notDeepEqual(next, first);
  assert.equal(created.length, 2);
  assert.deepEqual(created[0]!.params, { trigger: "remote", repository: remote, revision: head,
    event: { type: "flag_changed", payload: { flag: "new-checkout", enabled: true, delivery: "d1" } } });
});

test("an event with no handler, a bad signature, or an unlanded head starts nothing", async () => {
  const { created, workflow } = runs();
  const environment = repository(ciTs);
  assert.deepEqual(await ingestEvent(await post({ type: "workers_alert", worker: "app", alert: "errors" }), environment, workflow, landed, routes),
    { status: "ignored", reason: "no WorkersAlert handler in main's .agents/ci.ts" });
  assert.equal((await ingestEvent(await post({ type: "flag_changed", flag: "x", enabled: true }, "wrong"), environment, workflow, landed, routes)).status, "rejected");
  assert.equal((await ingestEvent(await post({ type: "flag_changed", flag: "x", enabled: true }), environment, workflow, async () => false, routes)).status, "ignored");
  assert.equal((await ingestEvent(await post({ type: "push" }), environment, workflow, landed, routes)).status, "rejected");
  const refused = "this month's $50 budget is used";
  assert.deepEqual(await ingestEvent(await post({ type: "flag_changed", flag: "x", enabled: true }), environment, workflow, landed, routes, { budgetNotice: async () => ({ refused, lines: [] }) }),
    { status: "ignored", reason: refused });
  assert.equal(created.length, 0);
});

test("an event run deploys only when its landed handler is granted the token; it neither writes nor reads receipts", async () => {
  const fixed = { CLOUDFLARE_DEPLOY_TOKEN: "deploy-token", EFFECT_CI_DEPLOY_ACCOUNT_ID: "a".repeat(32), EFFECT_CI_DEPLOY_REFS: "refs/heads/main" };
  const event = { type: "flag_changed", payload: { flag: "x", enabled: true } };
  const payload = { EFFECT_CI_EVENT: "flag_changed", EFFECT_CI_EVENT_PAYLOAD: '{"flag":"x","enabled":true}' };
  assert.deepEqual(await runEnvironment(fixed as never, { instanceId: "event-app-1", landed: false, event }, async () => {}), payload);
  assert.deepEqual(await runEnvironment(fixed as never, { instanceId: "event-app-1", landed: true, event }, async () => {}),
    { ...payload, CLOUDFLARE_API_TOKEN: "deploy-token", CLOUDFLARE_ACCOUNT_ID: "a".repeat(32) });
  assert.deepEqual(reuseNamespacesOf({ trigger: "remote", revision: head }, "refs/heads/main", false), { reads: [] });
});

// Cloudflare Notifications' generic webhook schema (developers.cloudflare.com/notifications/reference/webhook-payload-schema).
const cloudflareAlert = (data: object) => ({ name: "Workers alert", text: "Error rate above 5% for checkout-api", data, ts: 1797862954,
  account_id: "a".repeat(32), policy_id: "p1", policy_name: "checkout errors", alert_type: "workers_alert", alert_correlation_id: "corr-1" });
const fromCloudflare = (body: object, auth = secret) => new Request("https://host.example/events/app/cloudflare",
  { method: "POST", body: JSON.stringify(body), headers: { "cf-webhook-auth": auth } });

test("a Cloudflare Notifications webhook becomes a WorkersAlert; one alert is one run", async () => {
  const { created, workflow } = runs();
  const environment = repository(ciTs);
  const alertRoutes = async () => ({ on: { default: ["Push", "WorkersAlert"] } });
  const body = cloudflareAlert({ script_name: "checkout-api", dashboard_link: "https://dash.cloudflare.com/x" });
  const first = await ingestEvent(fromCloudflare(body), environment, workflow, landed, alertRoutes);
  const resent = await ingestEvent(fromCloudflare(body), environment, workflow, landed, alertRoutes);
  assert.equal(first.status, "started");
  assert.deepEqual(resent, first);
  assert.equal(created.length, 1);
  assert.deepEqual((created[0]!.params as { event: unknown }).event, { type: "workers_alert", payload: {
    worker: "checkout-api", alert: "workers_alert", url: "https://dash.cloudflare.com/x", text: "Error rate above 5% for checkout-api", delivery: "corr-1" } });
  // A wrong secret, and Cloudflare's "Test" button ({ text } only), start nothing.
  assert.equal((await ingestEvent(fromCloudflare(body, "wrong"), environment, workflow, landed, alertRoutes)).status, "rejected");
  assert.equal((await ingestEvent(fromCloudflare({ text: "Hello World!" }), environment, workflow, landed, alertRoutes)).status, "rejected");
  // Without a WorkersAlert handler, the alert is ignored.
  assert.equal((await ingestEvent(fromCloudflare(body), environment, workflow, landed, routes)).status, "ignored");
  assert.equal(created.length, 1);
});

test("a Cloudflare alert's worker is the one Worker it names, else the policy's name", async () => {
  const worker = async (data: object) => {
    const { created, workflow } = runs();
    await ingestEvent(fromCloudflare(cloudflareAlert(data)), repository(ciTs), workflow, landed, async () => ({ on: { default: ["WorkersAlert"] } }));
    return (created[0]!.params as { event: { payload: { worker: string } } }).event.payload.worker;
  };
  // "Workers alert" in Cloudflare's schema: data.scripts[].script_name.
  assert.equal(await worker({ alert_type: "string", scripts: [{ script_name: "checkout-api", request_count_value: 0 }] }), "checkout-api");
  // An Issue's alert (workers_observability_real_time_issue) isn't in that schema. These are the fields of one
  // Cloudflare sent on 2026-10-14 (test/apps/repair-events/src/live-issue.test.ts checks them on that alert).
  const issue = (...names: ReadonlyArray<string>) => ({ state_event: "ALERT_STATE_EVENT_START", issue: { count: "1", type: "ISSUE_TYPE_EXCEPTION",
    title: "Error: boom · at fetch (index.js)", services: names.map(name => ({ name, type: "SERVICE_TYPE_WORKER" })) } });
  assert.equal(await worker(issue("checkout-api")), "checkout-api");
  // "Workers observability alert" in the schema names no Worker; two Workers are not one.
  assert.equal(await worker({ config: { id: "string", name: "string" }, status: "PENDING" }), "checkout errors");
  assert.equal(await worker(issue("checkout-api", "cart-api")), "checkout errors");
});
