import assert from "node:assert/strict";
import test from "node:test";
import { containersApiEnabled, containersToken, revokeRunCredentials, runEnvironment, runTokenName } from "./deploy-credentials.ts";

const account = "a".repeat(32);
const configured = { CLOUDFLARE_TOKEN_ISSUER: "issuer-secret", EFFECT_CI_DEPLOY_ACCOUNT_ID: account };

const fakeApi = () => {
  const calls: Array<{ method: string; path: string; body?: unknown }> = [];
  let tokens: Array<{ id: string; name: string }> = [{ id: "other", name: "someone else" }];
  const fetcher = (async (input: string, init: RequestInit = {}) => {
    const url = new URL(input);
    const method = init.method ?? "GET";
    const path = url.pathname.replace("/client/v4", "") + url.search;
    assert.equal((init.headers as Record<string, string>).authorization, "Bearer issuer-secret");
    calls.push({ method, path, ...(init.body ? { body: JSON.parse(String(init.body)) } : {}) });
    const ok = (result: unknown) => Response.json({ success: true, result });
    if (url.pathname.endsWith("/tokens/permission_groups")) return ok([{ id: "workers-write", name: url.searchParams.get("name") }]);
    if (method === "POST") {
      const body = JSON.parse(String(init.body)) as { name: string };
      const id = `t${tokens.length}`;
      tokens.push({ id, name: body.name });
      return ok({ id, value: `secret-${id}` });
    }
    if (method === "DELETE") {
      tokens = tokens.filter(token => !url.pathname.endsWith(`/${token.id}`));
      return ok({ id: url.pathname.split("/").at(-1) });
    }
    return ok(tokens);
  }) as typeof fetch;
  /** The runs written down before a token was asked for, each with the API calls made until then. */
  const written: Array<{ run: string; calls: number }> = [];
  const minting = async (run: string) => { written.push({ run, calls: calls.length }); };
  return { calls, fetcher, minting, written, tokens: () => tokens };
};

test("feature-branch runs get the push event but no credential", async () => {
  const api = fakeApi();
  assert.deepEqual(await runEnvironment(configured, { instanceId: "run-1", ref: "refs/heads/feat/x" }, api.minting, api.fetcher),
    { EFFECT_CI_EVENT: "push", GITHUB_REF: "refs/heads/feat/x" });
  assert.equal(api.calls.length, 0);
});

test("a commit waiting in main's merge queue is a MergeQueue event and never gets a deploy token", async () => {
  const api = fakeApi();
  const revision = "b".repeat(40);
  const ref = `refs/effect-ci/queue/main/${revision}`;
  assert.deepEqual(await runEnvironment({ ...configured, CLOUDFLARE_DEPLOY_TOKEN: "deploy-token" },
    { instanceId: "run-q", ref, queue: { base: "main" }, revision }, api.minting, api.fetcher), {
    EFFECT_CI_EVENT: "merge_group", GITHUB_REF: ref,
    EFFECT_CI_EVENT_PAYLOAD: JSON.stringify({ merge_group: { base_ref: "refs/heads/main", head_ref: ref, head_sha: revision } }),
  });
  assert.equal(api.calls.length, 0);
});

test("hosts without an issuer never mint", async () => {
  const api = fakeApi();
  assert.deepEqual(await runEnvironment({}, { instanceId: "run-1", ref: "refs/heads/main" }, api.minting, api.fetcher),
    { EFFECT_CI_EVENT: "push", GITHUB_REF: "refs/heads/main" });
  assert.equal(api.calls.length, 0);
});

test("main runs get a short-lived Workers Scripts Write token for the account, revoked by run name", async () => {
  const api = fakeApi();
  const environment = await runEnvironment(configured, { instanceId: "run-1", ref: "refs/heads/main", landed: true }, api.minting, api.fetcher);
  assert.deepEqual(environment, {
    EFFECT_CI_EVENT: "push", GITHUB_REF: "refs/heads/main",
    CLOUDFLARE_API_TOKEN: "secret-t1", CLOUDFLARE_ACCOUNT_ID: account,
  });
  const create = api.calls.find(call => call.method === "POST")!.body as {
    name: string; expires_on: string; policies: Array<{ permission_groups: Array<{ id: string }>; resources: Record<string, string> }>;
  };
  assert.equal(create.name, runTokenName("run-1"));
  assert.match(create.expires_on, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
  assert.ok(Date.parse(create.expires_on) - Date.now() <= 30 * 60_000);
  assert.deepEqual(create.policies[0]!.permission_groups, [{ id: "workers-write" }]);
  assert.deepEqual(create.policies[0]!.resources, { [`com.cloudflare.api.account.${account}`]: "*" });

  // A retried step mints again; revocation removes every token of the run, nothing else.
  await runEnvironment(configured, { instanceId: "run-1", ref: "refs/heads/main", landed: true }, api.minting, api.fetcher);
  assert.equal(await revokeRunCredentials(configured, "run-1", api.fetcher), 2);
  assert.deepEqual(api.tokens(), [{ id: "other", name: "someone else" }]);
});

test("a main run of a commit the host did not land (a raw push, POST /runs) gets no token", async () => {
  const api = fakeApi();
  for (const landed of [false, undefined])
    assert.deepEqual(await runEnvironment({ ...configured, CLOUDFLARE_DEPLOY_TOKEN: "deploy-token" },
      { instanceId: "run-5", ref: "refs/heads/main", ...(landed === undefined ? {} : { landed }) }, api.minting, api.fetcher),
      { EFFECT_CI_EVENT: "push", GITHUB_REF: "refs/heads/main" });
  assert.equal(api.calls.length, 0);
});

test("a landed run on any repository's default branch gets a token, whatever the branch is called; a branch's run gets none", async () => {
  for (const [landed, token] of [[true, true], [false, false]] as const) {
    const environment = await runEnvironment({ ...configured, EFFECT_CI_DEPLOY_REFS: "" }, { instanceId: "run-6", ref: "refs/heads/master", landed }, async () => {}, fakeApi().fetcher);
    assert.equal(environment.CLOUDFLARE_API_TOKEN !== undefined, token);
  }
});

test("allowed refs are configurable", async () => {
  const api = fakeApi();
  const environment = await runEnvironment({ ...configured, EFFECT_CI_DEPLOY_REFS: "refs/heads/release" },
    { instanceId: "run-2", ref: "refs/heads/main", landed: true }, api.minting, api.fetcher);
  assert.equal(environment.CLOUDFLARE_API_TOKEN, undefined);
});

test("per-run tokens are user tokens created by the issuer", async () => {
  const api = fakeApi();
  await runEnvironment(configured, { instanceId: "run-3", ref: "refs/heads/main", landed: true }, api.minting, api.fetcher);
  assert.deepEqual(api.calls.map(call => `${call.method} ${call.path.split("?")[0]}`),
    ["GET /user/tokens/permission_groups", "POST /user/tokens"]);
});

test("without an issuer, a deploy-only token reaches main runs as-is, and there is nothing to revoke", async () => {
  const api = fakeApi();
  const environment = { CLOUDFLARE_DEPLOY_TOKEN: "deploy-secret", EFFECT_CI_DEPLOY_ACCOUNT_ID: account };
  assert.equal((await runEnvironment(environment, { instanceId: "run-4", ref: "refs/heads/main", landed: true }, api.minting, api.fetcher)).CLOUDFLARE_API_TOKEN, "deploy-secret");
  assert.equal((await runEnvironment(environment, { instanceId: "run-4", ref: "refs/heads/feat" }, api.minting, api.fetcher)).CLOUDFLARE_API_TOKEN, undefined);
  assert.equal(await revokeRunCredentials(environment, "run-4", api.fetcher), 0);
  assert.equal(api.calls.length, 0);
});

test("a host with only the account's Containers token uses it as-is and never mints or deploys", async () => {
  const api = fakeApi();
  const host = { CLOUDFLARE_CONTAINERS_TOKEN: "containers-secret", EFFECT_CI_DEPLOY_ACCOUNT_ID: account };
  assert.equal(containersApiEnabled(host), true);
  assert.equal(await containersToken(host, "run-1", api.minting, api.fetcher), "containers-secret");
  assert.deepEqual(await runEnvironment(host, { instanceId: "run-1", ref: "refs/heads/main", landed: true }, api.minting, api.fetcher),
    { EFFECT_CI_EVENT: "push", GITHUB_REF: "refs/heads/main" });
  assert.equal(api.calls.length, 0);
  assert.equal(containersApiEnabled({ CLOUDFLARE_CONTAINERS_TOKEN: "containers-secret" }), false);
  assert.equal(containersApiEnabled({ EFFECT_CI_DEPLOY_ACCOUNT_ID: account }), false);
});

test("with the issuer, a Containers token is a per-run Workers Containers Write token", async () => {
  const api = fakeApi();
  assert.equal(containersApiEnabled(configured), true);
  await containersToken(configured, "run-1", api.minting, api.fetcher);
  const create = api.calls.find(call => call.method === "POST");
  assert.equal((create?.body as { name: string }).name, runTokenName("run-1"));
});

test("a run is written down before it mints any token, and none is minted when that fails: one not written down has nothing to revoke", async () => {
  const mints = [
    (api: ReturnType<typeof fakeApi>, minting = api.minting) => runEnvironment(configured, { instanceId: "run-7", ref: "refs/heads/main", landed: true }, minting, api.fetcher),
    (api: ReturnType<typeof fakeApi>, minting = api.minting) => containersToken(configured, "run-7", minting, api.fetcher),
  ];
  for (const mint of mints) {
    const api = fakeApi();
    await mint(api);
    assert.deepEqual(api.written, [{ run: "run-7", calls: 0 }]);
    const lost = fakeApi();
    await assert.rejects(mint(lost, async () => { throw Error("the host's Object restarted"); }), /restarted/);
    assert.deepEqual(lost.calls, [], "no token was asked for");
  }
  // What a source change's queue run does: its commit hasn't landed, so nothing is written down.
  const api = fakeApi();
  await runEnvironment(configured, { instanceId: "run-8", ref: "refs/effect-ci/queue/main/x", queue: { base: "main" }, landed: false }, api.minting, api.fetcher);
  assert.deepEqual([api.written, api.calls], [[], []]);
});
