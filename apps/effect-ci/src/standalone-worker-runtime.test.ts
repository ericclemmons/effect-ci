import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { realpath } from "node:fs/promises";
import { createRequire } from "node:module";
import test from "node:test";

import { exportJWK, generateKeyPair, SignJWT } from "jose";

const require = createRequire(import.meta.url);
const plugin = await realpath(new URL("../node_modules/@cloudflare/vite-plugin", import.meta.url));
const { Miniflare } = require(require.resolve("miniflare", { paths: [plugin] }));
const { build } = require(require.resolve("esbuild", { paths: [plugin] }));

const issuer = "https://acme.cloudflareaccess.com", audience = "a".repeat(64);
const team = await generateKeyPair("RS256"), stranger = await generateKeyPair("RS256");
const accessToken = (claims: Record<string, unknown>, { key = team.privateKey, aud = audience, exp = "1h" }: { key?: CryptoKey; aud?: string; exp?: string | number } = {}) =>
  new SignJWT(claims).setProtectedHeader({ alg: "RS256", kid: "team" }).setIssuer(issuer).setAudience(aud).setIssuedAt().setExpirationTime(exp).sign(key);

test(
  "standalone entrypoint works in workerd with another identity and no demo service exports",
  { timeout: 30_000 },
  async () => {
    const output = await build({
      entryPoints: [new URL("standalone-worker.ts", import.meta.url).pathname],
      bundle: true,
      write: false,
      format: "esm",
      target: "esnext",
      platform: "neutral",
      external: ["cloudflare:workers", "node:*"],
      conditions: ["workerd", "import"],
      metafile: true,
      // The built repository browser (repo-browser/dist/page.txt) is not part of this test.
      plugins: [{
        name: "repo-browser-page",
        setup(build: { onResolve: Function; onLoad: Function }) {
          build.onResolve({ filter: /repo-browser\/dist\/page\.txt$/ }, () => ({ path: "page.txt", namespace: "repo-browser" }));
          build.onLoad({ filter: /.*/, namespace: "repo-browser" }, () => ({
            loader: "text", contents: JSON.stringify({ html: "<meta content=\"__EFFECT_CI_NAMESPACE__\">", files: {} }),
          }));
        },
      }],
    });
    const code = output.outputFiles[0].text;
    assert.deepEqual(
      Object.keys(output.metafile.inputs).filter((path) =>
        /apps\/effect-ci\/src\/(demo|small-change|repair|public-incident)/.test(path),
      ),
      [],
    );
    const runtime = new Miniflare({
      workers: [
        {
          config: {
            name: "acme-self-host",
            compatibilityDate: "2026-10-07",
            compatibilityFlags: ["nodejs_compat"],
            manifest: {
              mainModule: "index.js",
              modules: { "index.js": { type: "esm", contents: code } },
            },
            exports: { EffectCIWorkflow: { type: "workflow", name: "acme-self-host-workflow" }, GitHubPush: { type: "durable-object", storage: "sqlite" } },
            env: {
              EFFECT_CI_GITHUB_APP: { type: "text", value: JSON.stringify({ id: 1, slug: "effect-ci-acme", privateKey: "unused", webhookSecret: "github-hook-secret" }) },
              GITHUB_APP_ID: { type: "text", value: "1234" },
              GITHUB_WEBHOOK_SECRET: { type: "text", value: "fixture-webhook-secret" },
              EFFECT_CI_API_TOKEN: { type: "text", value: "fixture-private-api-token" },
              EFFECT_CI_CLI_VERSION: { type: "text", value: "9.8.7" },
              EFFECT_CI_ACCESS_ISSUER: { type: "text", value: issuer },
              EFFECT_CI_ACCESS_AUD: { type: "text", value: audience },
            },
          },
          // The Access team's keys.
          dev: { outboundService: { type: "fetcher", handler: async () =>
            Response.json({ keys: [{ ...await exportJWK(team.publicKey), kid: "team", alg: "RS256" }] }) } },
        },
      ],
    });
    try {
      const request = (path: string, init?: RequestInit) =>
        runtime.dispatchFetch("https://acme.invalid" + path, init);
      assert.equal((await request("/capabilities")).status, 401);
      const authenticated = { headers: { authorization: "Bearer fixture-private-api-token" } };
      const response = await request("/capabilities", authenticated);
      assert.equal(response.status, 200);
      const capabilities = await response.json();
      assert.equal(capabilities.protocol, "effect-ci-remote-v1");
      assert.deepEqual(capabilities.targets, []);
      assert.equal(capabilities.targetDiscovery, "project");
      assert.deepEqual(capabilities.authentication, ["api-token", "cloudflare-access-identity"]);
      assert.deepEqual(capabilities.artifacts, undefined, "no Artifacts binding, no push target");
      assert.equal((await request("/demo/capabilities", authenticated)).status, 404);
      // A run ID the host never started is a 404, not a Worker exception.
      for (const path of ["/runs/no-such-run", "/runs/no-such-run/events"]) {
        const missing = await request(path, authenticated);
        assert.equal(missing.status, 404, path);
        assert.equal(await missing.text(), "No such run\n", path);
      }
      // Only a person answers from the run's page: the token Access signed says who.
      const ada = await accessToken({ email: "ada@example.com" });
      const answer = async (headers: Record<string, string>) => {
        const response = await request("/runs/no-such-run/approvals/deploy", { method: "POST", body: JSON.stringify({ decision: "approved" }),
          headers: { origin: "https://acme.invalid", "content-type": "application/json", ...headers } });
        return [response.status, (await response.text()).trim()];
      };
      const browser = { "sec-fetch-site": "same-origin" }, nobody = [403, "Only a person who signs in to this host can answer here."];
      for (const [who, headers] of Object.entries({
        "only a header": { "cf-access-authenticated-user-email": "ada@example.com" },
        "the API token": { ...authenticated.headers, "cf-access-authenticated-user-email": "ada@example.com" },
        "a service token": { "cf-access-jwt-assertion": await accessToken({ common_name: "ci.access", sub: "" }), "cf-access-authenticated-user-email": "ada@example.com" },
        "another team's key": { "cf-access-jwt-assertion": await accessToken({ email: "ada@example.com" }, { key: stranger.privateKey }) },
        "another application": { "cf-access-jwt-assertion": await accessToken({ email: "ada@example.com" }, { aud: "b".repeat(64) }) },
        "an expired sign-in": { "cf-access-jwt-assertion": await accessToken({ email: "ada@example.com" }, { exp: Math.floor(Date.now() / 1000) - 60 }) },
      })) assert.deepEqual(await answer({ ...headers, ...browser }), nobody, who);
      const refused = [401, "Unauthorized"], signedIn = { "cf-access-jwt-assertion": ada };
      assert.deepEqual(await answer({ ...signedIn, origin: "https://evil.example" }), refused);
      assert.deepEqual(await answer({ ...signedIn, "sec-fetch-site": "cross-site" }), refused);
      assert.deepEqual(await answer({ ...signedIn, "content-type": "application/x-www-form-urlencoded" }), refused);
      assert.equal((await request("/runs/no-such-run/approvals/deploy", { headers: signedIn })).status, 401, "a GET never answers");
      assert.deepEqual(await answer({ ...signedIn, ...browser }), [404, "No such run"], "a person's answer reaches the run");
      // `ci approve` passes on a yes with an agent's token too.
      assert.deepEqual(await answer({ "cf-access-jwt-assertion": await accessToken({ common_name: "ci.access", sub: "" }) }), [404, "No such run"]);
      assert.deepEqual(await answer({ "cf-access-jwt-assertion": await accessToken({ email: "ada@example.com" }, { key: stranger.privateKey }) }), refused);
      assert.deepEqual(await answer({ "cf-access-authenticated-user-email": "ada@example.com" }), refused);
      // The signed-in homepage: JSON for agents, HTML for browsers, nothing without auth.
      assert.equal((await request("/")).status, 401);
      const home = await request("/", { headers: { ...authenticated.headers, accept: "application/json" } });
      assert.equal(home.status, 200);
      assert.deepEqual(await home.json(), {
        host: "acme.invalid", url: "https://acme.invalid", version: "9.8.7", status: "ready",
        nextSteps: ["effect-ci login https://acme.invalid", "effect-ci push"],
        docs: "https://effect-ci-docs.ericclemmons.workers.dev/walkthrough/",
        repositories: "https://acme.invalid/repos",
      });
      const page = await request("/", { headers: { ...authenticated.headers, accept: "text/html" } });
      assert.match(page.headers.get("content-type") ?? "", /^text\/html/);
      const html = await page.text();
      for (const text of ["acme.invalid", "effect-ci 9.8.7", "ready", "effect-ci login https://acme.invalid", "effect-ci push",
        "https://effect-ci-docs.ericclemmons.workers.dev/walkthrough/"]) assert.ok(html.includes(text), text);
      // The repository browser needs a sign-in and the host's Artifacts namespace.
      assert.equal((await request("/repos")).status, 401);
      assert.equal((await request("/repos", authenticated)).status, 404, "no Artifacts binding, no repositories");
      // Each commit's checks: signed in, with full hashes.
      assert.equal((await request("/api/checks?repo=app&commits=" + "a".repeat(40))).status, 401);
      assert.equal((await request("/api/checks?repo=app&commits=main", authenticated)).status, 400);
      // A repository connected with `ci connect github`: GitHub can't sign in, so the host checks its signature itself.
      const signed = async (event: string, payload: object) => {
        const body = JSON.stringify(payload), key = createHmac("sha256", "github-hook-secret").update(body).digest("hex");
        return request("/events/github/webhook", { method: "POST", body, headers: { "x-github-event": event, "x-github-delivery": "d-1", "x-hub-signature-256": `sha256=${key}` } });
      };
      assert.equal((await request("/events/github/webhook", { method: "POST", body: "{}", headers: { "x-github-event": "ping" } })).status, 401);
      assert.deepEqual(await (await signed("ping", { zen: "hi" })).json(), { status: "ignored", reason: "pong" });
      const push = { ref: "refs/heads/feature", after: "b".repeat(40), installation: { id: 7 },
        repository: { full_name: "ada/app", name: "app", clone_url: "https://github.com/ada/app.git", default_branch: "main" } };
      assert.equal((await (await signed("push", { ...push, ref: "refs/tags/v1" })).json() as { reason: string }).reason, "refs/tags/v1 is not a branch");
      const accepted = await signed("push", push);
      assert.equal(accepted.status, 202);
      assert.deepEqual(await accepted.json(), { status: "accepted", repository: "ada/app", ref: "refs/heads/feature" });
      // No GitHub App, OIDC enrollment or deploy-token broker on a standalone host.
      for (const path of ["/webhooks/github", "/api/oidc/repositories", "/oidc/repositories", "/token"])
        assert.equal((await request(path, { ...authenticated, method: "POST", body: "{}" })).status, 404, path);
    } finally {
      await runtime.dispose();
    }
    // Without Cloudflare Access in front (ctx.access) and without an explicitly
    // configured API token, the host serves nothing.
    const open = new Miniflare({
      workers: [{ config: { name: "acme-open", compatibilityDate: "2026-10-07", compatibilityFlags: ["nodejs_compat"],
        manifest: { mainModule: "index.js", modules: { "index.js": { type: "esm", contents: code } } },
        exports: { EffectCIWorkflow: { type: "workflow", name: "acme-open-workflow" } } } }],
    });
    try {
      for (const path of ["/capabilities", "/runs", "/git/app.git/info/refs", "/", "/repos", "/api/artifacts/namespaces/effect-ci/repos"]) {
        const response = await open.dispatchFetch("https://acme.invalid" + path);
        assert.equal(response.status, 401, path);
        // Git clients get the credential-helper hint; everything else the Access message.
        assert.match(await response.text(), path.startsWith("/git/") ? /effect-ci login https:\/\/acme\.invalid/ : /Cloudflare Access is required/, path);
      }
    } finally {
      await open.dispose();
    }
  },
);
