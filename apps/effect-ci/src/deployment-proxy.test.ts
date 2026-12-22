import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DeploymentProxy, deploymentToken } from "./deployment-proxy.ts";

test("default upstream fetch works in actual Workerd, with host authentication and streamed request body", async () => {
  const require = createRequire(import.meta.url);
  const plugin = await realpath(new URL("../node_modules/@cloudflare/vite-plugin", import.meta.url));
  const { Miniflare } = require(require.resolve("miniflare", { paths: [plugin] }));
  const { build } = require(require.resolve("esbuild", { paths: [plugin] }));
  const output = await build({ stdin: {
    resolveDir: new URL(".", import.meta.url).pathname, loader: "ts", contents: `
      import {DeploymentProxy} from './deployment-proxy.ts';
      export default {async fetch(request){
        const proxy=new DeploymentProxy('account','host-fixture-token');
        return proxy.fetch(new Request('https://api.cloudflare.com/client/v4/accounts/account/workers/workers/fixture',{
          method:request.method,headers:{authorization:'Bearer effect-ci-outbound-proxy'},
          ...(request.method==='POST'?{body:request.body}:{}),
        }));
      }};
    ` }, bundle: true, format: "esm", platform: "neutral", target: "esnext", write: false });
  const runtime = new Miniflare({ workers: [
    { config: { name: "deployment-proxy-test", compatibilityDate: "2026-10-07",
      manifest: { mainModule: "index.js", modules: { "index.js": { type: "esm", contents: output.outputFiles[0].text } } }, exports: {} },
      dev: { outboundService: { type: "worker", worker: "cloudflare-api-fixture" } } },
    { config: { name: "cloudflare-api-fixture", compatibilityDate: "2026-10-07", exports: {},
      manifest: { mainModule: "index.js", modules: { "index.js": { type: "esm", contents: `
        export default {async fetch(request){
          if(request.headers.get('authorization')!=='Bearer host-fixture-token')return new Response('unauthorized',{status:401});
          if(request.redirect!=='manual')throw Error('Redirect policy changed');
          return Response.json({method:request.method,body:await request.text()});
        }};
      ` } } } } },
  ] });
  try {
    for (const method of ["GET", "POST"]) {
      const response = await runtime.dispatchFetch("https://proxy.invalid/", { method,
        ...(method === "POST" ? { body: "fixture upload" } : {}) });
      const body = await response.text();
      assert.equal(response.status, 200, body);
      assert.deepEqual(JSON.parse(body), { method, body: method === "POST" ? "fixture upload" : "" });
    }
  } finally { await runtime.dispose(); }
});

test("outbound proxy adds host-only account and registry authentication, never returning registry secrets", async () => {
  const calls: Request[] = [];
  const proxy = new DeploymentProxy("account", "private-account-token", async request => {
    calls.push(request);
    return request.url.endsWith("/credentials")
      ? Response.json({ success: true, result: { username: "v1", password: "private-registry-password" } })
      : new Response("ok");
  });
  const send = (url: string) => proxy.fetch(new Request(url, { headers: { authorization: `Bearer ${deploymentToken}` } }));
  assert.equal((await send("https://registry.cloudflare.com/v2/")).status, 403);
  const result = await send("https://api.cloudflare.com/client/v4/accounts/account/containers/registries/registry.cloudflare.com/credentials");
  assert.equal(await result.text(), JSON.stringify({ success: true, result: { username: deploymentToken, password: deploymentToken } }));
  assert.equal(calls[0].headers.get("authorization"), "Bearer private-account-token");
  assert.equal(await (await send("https://registry.cloudflare.com/v2/account/image/manifests/latest")).text(), "ok");
  assert.equal(calls[1].headers.get("authorization"), `Basic ${btoa("v1:private-registry-password")}`);
  for (const url of ["https://api.cloudflare.com/client/v4/accounts/other/workers/scripts", "http://api.cloudflare.com/client/v4/accounts/account/workers/scripts", "https://attacker.invalid/", "https://api.cloudflare.com/client/v4/user/tokens"])
    assert.equal((await send(url)).status, 403);
  assert.equal(calls.length, 2);
});

test("only the placeholder becomes the run's token: a key of the command's own stays, and no key stays no key", async () => {
  const sent: Array<string | null> = [];
  const proxy = new DeploymentProxy("account", "private", async request => {
    sent.push(request.headers.get("authorization"));
    return new Response("ok");
  });
  const send = (path: string, authorization?: string) => proxy.fetch(new Request(`https://api.cloudflare.com/client/v4/accounts/${path}`,
    { method: "POST", ...(authorization ? { headers: { authorization } } : {}) }));
  await send("account/workers/scripts/app", `Bearer ${deploymentToken}`);
  await send("account/workers/assets/upload?base64=true", "Bearer upload-key");
  await send("account/workers/scripts/app", `Bearer ${deploymentToken}-and-more`);
  await send("account/workers/scripts/app");
  assert.deepEqual(sent, ["Bearer private", "Bearer upload-key", `Bearer ${deploymentToken}-and-more`, null]);
  assert.equal((await send("other/workers/assets/upload?base64=true", "Bearer upload-key")).status, 403);
  assert.equal(sent.length, 4);
});

test("cf deploys a site with page files through the proxy, twice, and never sees the run's token", { timeout: 60_000 }, async t => {
  const requests: string[] = [], refused: string[] = [];
  let uploaded = false;
  const cloudflare = async (request: Request) => {
    const path = new URL(request.url).pathname.replace("/client/v4/accounts/account/workers", ""), key = request.headers.get("authorization");
    const ok = (result: unknown, status = 200) => Response.json({ success: true, errors: [], messages: [], result }, { status });
    requests.push(`${request.method} ${path}`);
    // Like Cloudflare: page files are taken only with the upload's own key, everything else only with the token.
    if (key !== (path.startsWith("/assets/upload") ? "Bearer upload-key" : "Bearer run-token")) {
      refused.push(`${request.method} ${path}`);
      return new Response("Unauthorized", { status: 401 });
    }
    if (path.endsWith("/assets-upload-session")) {
      const { manifest } = await request.json() as { manifest: Record<string, { hash: string }> };
      // A second deploy of the same files has nothing to upload: the session answers with the completion key.
      return ok(uploaded ? { jwt: "completion-key", buckets: [] } : { jwt: "upload-key", buckets: [Object.values(manifest).map(file => file.hash)] });
    }
    if (path.startsWith("/assets/upload")) { uploaded = true; return ok({ jwt: "completion-key" }, 201); }
    if (path === "/subdomain") return ok({ subdomain: "example" });
    if (path.endsWith("/deployments")) return ok({ deployments: [] });
    if (path.startsWith("/services/")) return Response.json({ success: false, errors: [{ code: 10090, message: "not found" }], result: null }, { status: 404 });
    if (request.method === "PUT") assert.match(await request.text(), /completion-key/);
    return ok({ id: "app", enabled: true, previews_enabled: false, subdomain: { enabled: true, previews_enabled: false }, deployment_id: "1", startup_time_ms: 1 });
  };
  const proxy = new DeploymentProxy("account", "run-token", cloudflare);
  const server = createServer(async (incoming, outgoing) => {
    const chunks: Buffer[] = [];
    for await (const chunk of incoming) chunks.push(chunk as Buffer);
    const headers = new Headers();
    for (const [name, value] of Object.entries(incoming.headers)) if (typeof value === "string") headers.set(name, value);
    const response = await proxy.fetch(new Request(new URL(incoming.url!, "https://api.cloudflare.com"),
      { method: incoming.method!, headers, ...(chunks.length ? { body: Buffer.concat(chunks) } : {}) }));
    outgoing.writeHead(response.status, Object.fromEntries(response.headers));
    outgoing.end(Buffer.from(await response.arrayBuffer()));
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  const directory = await mkdtemp(join(tmpdir(), "effect-ci-deploy-proxy-"));
  t.after(async () => { server.close(); await rm(directory, { recursive: true, force: true }); });
  await mkdir(join(directory, "app/public"), { recursive: true });
  await writeFile(join(directory, "app/public/index.html"), "<h1>Hello</h1>");
  const deploy = () => new Promise<string>((done, fail) => execFile(fileURLToPath(new URL("../node_modules/.bin/cf", import.meta.url)), ["deploy", "public"], {
    cwd: join(directory, "app"), encoding: "utf8", env: { PATH: process.env.PATH, HOME: directory, CI: "true", CLOUDFLARE_ACCOUNT_ID: "account",
      CLOUDFLARE_API_TOKEN: deploymentToken, CLOUDFLARE_API_BASE_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}/client/v4` },
  }, (error, stdout, stderr) => error ? fail(new Error(`${stdout}${stderr}\nrefused: ${refused.join(", ")}\n${requests.join("\n")}`)) : done(stdout + stderr)));
  const output = await deploy() + await deploy();
  assert.deepEqual(refused, []);
  assert.equal(requests.filter(request => request.startsWith("POST /assets/upload")).length, 1, requests.join("\n"));
  assert.equal(requests.filter(request => request.startsWith("PUT /scripts/app")).length, 2, requests.join("\n"));
  assert.doesNotMatch(output, /run-token/);
});

test("proxy does not follow redirects or expose transport error credentials", async () => {
  const proxy = new DeploymentProxy("account", "private", async request => {
    assert.equal(request.redirect, "manual");
    throw Error("private");
  });
  const result = await proxy.fetch(new Request("https://api.cloudflare.com/client/v4/accounts/account/workers/scripts"));
  assert.equal(result.status, 502);
  assert.equal(await result.text(), "Deployment upstream request failed");
});

test("Docker bearer exchanges also retain real tokens outside the container", async () => {
  const proxy = new DeploymentProxy("account", "private", async request => {
    if (request.url.endsWith("/credentials")) return Response.json({ result: { username: "v1", password: "registry-secret" } });
    if (request.url.endsWith("/token")) return Response.json({ token: "registry-bearer", access_token: "registry-bearer", expires_in: 60 });
    assert.equal(request.headers.get("authorization"), "Bearer registry-bearer");
    return new Response("published");
  });
  await proxy.fetch(new Request("https://api.cloudflare.com/client/v4/accounts/account/containers/registries/registry.cloudflare.com/credentials"));
  const token = await (await proxy.fetch(new Request("https://registry.cloudflare.com/token"))).json();
  assert.deepEqual(token, { token: deploymentToken, access_token: deploymentToken, expires_in: 60 });
  assert.equal(await (await proxy.fetch(new Request("https://registry.cloudflare.com/v2/account/image/manifests/latest", {
    headers: { authorization: `Bearer ${deploymentToken}` },
  }))).text(), "published");
});

test("a registry login the host already holds authenticates Docker's dummy one, and never leaves the proxy", async () => {
  const calls: Request[] = [];
  const proxy = new DeploymentProxy("account", "", async request => { calls.push(request); return new Response("ok"); },
    { username: "v1", password: "private-push-password" });
  const dummy = `Basic ${btoa(`${deploymentToken}:${deploymentToken}`)}`;
  const response = await proxy.fetch(new Request("https://registry.cloudflare.com/v2/account/image/blobs/uploads/",
    { method: "POST", headers: { authorization: dummy } }));
  assert.equal(await response.text(), "ok");
  assert.equal(calls[0]!.headers.get("authorization"), `Basic ${btoa("v1:private-push-password")}`);
  assert.equal((await proxy.fetch(new Request("https://example.com/", { headers: { authorization: dummy } }))).status, 403,
    "the login is added only for Cloudflare's registry");
});

test("a host's deploy marks only the Workers it makes, with its last deployment, and a mark that fails never fails the deploy", async () => {
  // A Cloudflare account: `theirs` existed before the host; `failing` refuses the mark.
  const scripts = new Map<string, { tags: string[]; deployments: string[] }>([["theirs", { tags: [], deployments: ["d0"] }], ["failing", { tags: ["effect-ci-host-shop"], deployments: ["d0"] }]]);
  let next = 0;
  const timed: string[] = [];
  const upstream = async (request: Request): Promise<Response> => {
    const path = new URL(request.url).pathname.replace("/client/v4/accounts/account", ""), [, name, rest = ""] = /^\/workers\/scripts\/([^/]+)(\/.*)?$/.exec(path) ?? [];
    const ok = (result: unknown) => Response.json({ success: true, result });
    if (!name) return ok({});
    const script = scripts.get(name);
    if (request.method === "GET") return !script ? new Response("", { status: 404 })
      : rest === "/deployments" ? ok({ deployments: script.deployments.map((id, index) => ({ id, created_on: `2026-12-22T00:00:0${index}Z` })) }) : ok({ tags: script.tags });
    if (rest === "/script-settings" && request.method === "PATCH") {
      if (name === "failing") return new Response("", { status: 500 });
      script!.tags = (await request.json() as { tags: string[] }).tags; return ok({});
    }
    if (rest) return ok({});
    // An upload: a new deployment, and its tags as the upload says (none).
    const now = script ?? { tags: [], deployments: [] };
    now.tags = []; now.deployments.push(`d${++next}`); scripts.set(name, now);
    return ok({ id: name });
  };
  const deploy = async (name: string, method = "PUT", rest = "") => {
    const proxy = new DeploymentProxy("account", "host-token", upstream, undefined, { host: "shop", time: async (name, work) => { timed.push(name); return work(); } });
    const response = await proxy.fetch(new Request(`https://api.cloudflare.com/client/v4/accounts/account/workers/scripts/${name}${rest}`, { method, headers: { authorization: `Bearer ${deploymentToken}` }, body: "x" }));
    assert.equal(response.status, 200);
  };
  await deploy("site");
  assert.deepEqual(scripts.get("site")!.tags, ["effect-ci-host-shop", "effect-ci-deployment-d1"]);
  // Its own time in --profile.
  assert.deepEqual(timed, ["deploy proxy: is the live site the host's", "deploy proxy: mark the live site"]);
  // The next run's deploy: the host's own mark from before, so it is still the host's.
  await deploy("site");
  assert.deepEqual(scripts.get("site")!.tags, ["effect-ci-host-shop", "effect-ci-deployment-d2"]);
  // Someone deploys it by hand; a host run that then only sets a secret or uploads a version claims nothing.
  scripts.get("site")!.deployments.push("by-hand");
  await deploy("site", "PUT", "/secrets");
  await deploy("site", "POST", "/versions");
  assert.deepEqual(scripts.get("site")!.tags, ["effect-ci-host-shop", "effect-ci-deployment-d2"]);
  // Alchemy's state store is never a live site, even when a project's deploy makes it.
  await deploy("alchemy-state-store");
  assert.deepEqual(scripts.get("alchemy-state-store")!.tags, []);
  await deploy("theirs");
  assert.deepEqual(scripts.get("theirs")!.tags, []);
  await deploy("failing");
  // A host without its name marks nothing.
  const proxy = new DeploymentProxy("account", "host-token", upstream);
  await proxy.fetch(new Request("https://api.cloudflare.com/client/v4/accounts/account/workers/scripts/plain", { method: "PUT", headers: { authorization: `Bearer ${deploymentToken}` }, body: "x" }));
  assert.deepEqual(scripts.get("plain")!.tags, []);
});
