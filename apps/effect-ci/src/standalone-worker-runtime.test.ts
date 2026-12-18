import assert from "node:assert/strict";
import { realpath } from "node:fs/promises";
import { createRequire } from "node:module";
import test from "node:test";

const require = createRequire(import.meta.url);
const plugin = await realpath(new URL("../node_modules/@cloudflare/vite-plugin", import.meta.url));
const { Miniflare } = require(require.resolve("miniflare", { paths: [plugin] }));
const { build } = require(require.resolve("esbuild", { paths: [plugin] }));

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
            exports: { EffectCIWorkflow: { type: "workflow", name: "acme-self-host-workflow" } },
            env: {
              GITHUB_APP_ID: { type: "text", value: "1234" },
              GITHUB_WEBHOOK_SECRET: { type: "text", value: "fixture-webhook-secret" },
              EFFECT_CI_API_TOKEN: { type: "text", value: "fixture-private-api-token" },
              EFFECT_CI_CLI_VERSION: { type: "text", value: "9.8.7" },
            },
          },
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
