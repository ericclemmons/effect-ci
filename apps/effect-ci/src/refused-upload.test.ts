import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { DeploymentProxy, deploymentToken } from "./deployment-proxy.ts";
import { sendUpload } from "./refused-upload.ts";
import { SecretProxy, secretPlaceholder } from "./secret-proxy.ts";

const account = "https://api.cloudflare.com/client/v4/accounts/account", text = secretPlaceholder("SENTRY_DSN"), unfilled = [{ name: "SENTRY_DSN", text }];
const inChunks = (bytes: Uint8Array, size: number) => new ReadableStream<Uint8Array>({ start(controller) {
  for (let at = 0; at < bytes.length; at += size) controller.enqueue(bytes.slice(at, at + size));
  controller.close();
} });
/** What Cloudflare gets, and whether all of it came. */
const send = async (body: string, { path = "/workers/scripts/shop", size = 7, method = "PUT" } = {}) => {
  const got = { text: "", whole: false }, whys: Array<string> = [];
  const response = await sendUpload(new Request(account + path, { method, body: inChunks(new TextEncoder().encode(body), size), duplex: "half" } as RequestInit),
    { unfilled, refused: (_name, why) => whys.push(why) }, async request => {
      const decoder = new TextDecoder();
      for await (const chunk of request.body as unknown as AsyncIterable<Uint8Array>) got.text += decoder.decode(chunk, { stream: true });
      got.whole = true;
      return new Response("ok");
    });
  return { response, got, whys };
};

test("an upload with a placeholder breaks off before it, wherever it is and however it is cut", async () => {
  for (const size of [1, 7, 31, 1000]) for (const before of ["", "x", "const dsn = '", "y".repeat(400)]) for (const after of ["", "'\r\n--b--\r\n"]) {
    const { response, got, whys } = await send(before + text + after, { size });
    assert.equal(response.status, 400);
    assert.equal(got.whole, false);
    assert.ok(before.startsWith(got.text), got.text);
    assert.equal(whys.length, 1);
  }
});
test("in base64 too, wherever it starts", async () => {
  for (const pad of [0, 1, 2, 3, 100, 101, 102]) for (const size of [1, 13, 1000]) {
    const { response, got } = await send(Buffer.from("z".repeat(pad) + text + "zz").toString("base64"), { path: "/workers/assets/upload?base64=true", method: "POST", size });
    assert.equal(response.status, 400); assert.equal(got.whole, false);
  }
});
test("everything else arrives as it was sent", async () => {
  const other = "effect-ci-secret-OTHER-end, effect-ci-secret-SENTRY_DSN-en", large = "é".repeat(100_000);
  for (const body of [other, large, "", "a"]) assert.deepEqual((await send(body, { size: 4096 })).got, { text: body, whole: true });
  for (const path of ["/pages/projects/shop/deployments", "/workers/scripts/shop/secrets"]) assert.equal((await send(text, { path })).response.status, 400);
  const page = await sendUpload(new Request("https://api.cloudflare.com/client/v4/pages/assets/upload", { method: "POST", body: Buffer.from(text).toString("base64") }), { unfilled, refused: () => {} },
    async request => { await request.text(); return new Response("ok"); });
  assert.equal(page.status, 400);
  // Only uploads: a report to another service of Cloudflare's goes on, and so does anything to another host.
  assert.equal((await send(text, { path: "/storage/kv/namespaces/n/values/k" })).got.text, text);
  let sent = "";
  await sendUpload(new Request("https://logs.example.com/workers/", { method: "POST", body: text }), { unfilled, refused: () => assert.fail() }, async request => { sent = await request.text(); return new Response("ok"); });
  assert.equal(sent, text);
});
test("the reason names the secret and the way out that fits", async () => {
  const asset = await send(text, { path: "/workers/assets/upload", method: "POST" }), worker = await send(text);
  assert.match(asset.whys[0]!, /^SENTRY_DSN is a placeholder .* put it in a file of the project, such as \.env\.production, or write it in the command\.$/);
  assert.match(worker.whys[0]!, /cf workers secrets update SENTRY_DSN --worker <name>\. A deploy keeps it\./);
  const { errors } = await worker.response.json() as { errors: ReadonlyArray<{ message: string }> };
  assert.equal(errors[0]!.message, `effect-ci: ${worker.whys[0]}`);
});
test("both proxies refuse, also a secret another step got and the host's own token", async () => {
  const drain = async (request: Request) => { await request.text(); return new Response("ok"); }, put = (body: string, authorization: string) =>
    new Request(`${account}/workers/scripts/shop/secrets`, { method: "PUT", body, headers: { authorization } });
  const secret = new SecretProxy([{ name: "CF", value: "cf-value", hosts: ["api.cloudflare.com"] }], drain, unfilled);
  assert.equal((await secret.fetch(put(text, `Bearer ${secretPlaceholder("CF")}`))).status, 400);
  assert.match(secret.notes(true).join("\n"), /^SENTRY_DSN is a placeholder in this step, and this upload has it/);
  assert.equal((await secret.fetch(put("fine", `Bearer ${secretPlaceholder("CF")}`))).status, 200);
  const said: Array<string> = [], deploy = new DeploymentProxy("account", "private", drain, undefined, undefined,
    { unfilled: [...unfilled, { name: "CLOUDFLARE_API_TOKEN", text: deploymentToken, asset: false }], refused: name => said.push(name) });
  for (const body of [text, deploymentToken]) assert.equal((await deploy.fetch(put(body, `Bearer ${deploymentToken}`))).status, 400);
  assert.deepEqual(said, ["SENTRY_DSN", "CLOUDFLARE_API_TOKEN"]);
  // A page may show the host's dummy token: our own docs do.
  assert.equal((await deploy.fetch(new Request(`${account}/workers/assets/upload`, { method: "POST", body: deploymentToken }))).status, 200);
});

test("in actual Workerd, the server never gets a whole request", { timeout: 60_000 }, async t => {
  const require = createRequire(import.meta.url), plugin = await realpath(new URL("../node_modules/@cloudflare/vite-plugin", import.meta.url));
  const { Miniflare } = require(require.resolve("miniflare", { paths: [plugin] })), { build } = require(require.resolve("esbuild", { paths: [plugin] }));
  const got: Array<{ whole: boolean; text: string }> = [];
  const server = createServer((request, response) => {
    const one = { whole: false, text: "" }; got.push(one);
    request.on("data", chunk => { one.text += chunk; }).on("end", () => { one.whole = request.complete; response.end("ok"); }).on("error", () => {});
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done)); t.after(() => server.close());
  const output = await build({ stdin: { resolveDir: new URL(".", import.meta.url).pathname, loader: "ts", contents: `
    import { sendUpload } from "./refused-upload.ts";
    export default { fetch: request => sendUpload(new Request("${account}/workers/scripts/shop", request), { unfilled: ${JSON.stringify(unfilled)}, refused: () => {} },
      sent => fetch(new Request("http://127.0.0.1:${(server.address() as AddressInfo).port}/", sent))) };` }, bundle: true, format: "esm", platform: "neutral", target: "esnext", write: false });
  const runtime = new Miniflare({ workers: [{ config: { name: "refused-upload", compatibilityDate: "2026-10-07", manifest: { mainModule: "index.js", modules: { "index.js": { type: "esm", contents: output.outputFiles[0].text } } } } }] });
  t.after(() => runtime.dispose());
  const put = async (body: string) => { const response = await runtime.dispatchFetch("http://host.invalid/", { method: "PUT", body }); return [response.status, await response.text()]; };
  assert.deepEqual(await put("a".repeat(300_000)), [200, "ok"]);
  assert.equal(got[0]!.whole, true); assert.equal(got[0]!.text.length, 300_000);
  const [status, message] = await put("b".repeat(300_000) + text);
  assert.equal(status, 400); assert.match(message as string, /SENTRY_DSN is a placeholder/);
  assert.equal(got[1]?.whole ?? false, false);
});

test("cf shows the reason and fails, without a second try", { timeout: 60_000 }, async t => {
  let requests = 0, whole = 0;
  const proxy = new DeploymentProxy("account", "run-token", async request => { requests++; await request.text(); whole++; return Response.json({ success: true, errors: [], messages: [], result: {} }); },
    undefined, undefined, { unfilled, refused: () => {} });
  const server = createServer(async (incoming, outgoing) => {
    const chunks: Array<Buffer> = [], headers = new Headers();
    for await (const chunk of incoming) chunks.push(chunk as Buffer);
    for (const [name, value] of Object.entries(incoming.headers)) if (typeof value === "string") headers.set(name, value);
    const response = await proxy.fetch(new Request(new URL(incoming.url!, "https://api.cloudflare.com"), { method: incoming.method!, headers, ...(chunks.length ? { body: Buffer.concat(chunks) } : {}) }));
    outgoing.writeHead(response.status, Object.fromEntries(response.headers)).end(Buffer.from(await response.arrayBuffer()));
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  const directory = await mkdtemp(join(tmpdir(), "effect-ci-refused-"));
  t.after(async () => { server.close(); await rm(directory, { recursive: true, force: true }); });
  const { failed, output } = await new Promise<{ readonly failed: boolean; readonly output: string }>(done =>
    execFile(fileURLToPath(new URL("../node_modules/.bin/cf", import.meta.url)), ["workers", "secrets", "update", "SENTRY_DSN", "--worker", "shop", "--type", "secret_text", "--text", text], { cwd: directory, encoding: "utf8",
      env: { PATH: process.env.PATH, HOME: directory, CI: "true", CLOUDFLARE_ACCOUNT_ID: "account", CLOUDFLARE_API_TOKEN: deploymentToken,
        CLOUDFLARE_API_BASE_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}/client/v4` } }, (error, stdout, stderr) => done({ failed: !!error, output: stdout + stderr })));
  assert.equal(failed, true, output);
  assert.match(output.replace(/[\s│]+/g, " "), /SENTRY_DSN is a placeholder in this step/);
  assert.deepEqual([requests, whole], [1, 0], output);
});
