import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { gzipSync, zstdCompressSync, zstdDecompressSync } from "node:zlib";
import { pushCommand } from "./push-image.ts";

const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

/** A `docker` whose `save` writes an image with these layers, and a registry that keeps what it gets. */
const push = async (t: TestContext, { layers, saves = "", fails = () => 0, keeps = [] }: { layers: ReadonlyArray<Buffer>; saves?: string; fails?: (request: string, count: number) => number; keeps?: ReadonlyArray<string> }) => {
  const root = mkdtempSync(join(tmpdir(), "push-image-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const image = join(root, "image"), blobs = join(image, "blobs/sha256"), temporary = join(root, "tmp");
  mkdirSync(blobs, { recursive: true }); mkdirSync(temporary); mkdirSync(join(root, "bin"));
  const config = Buffer.from(JSON.stringify({ architecture: "amd64", os: "linux", rootfs: { type: "layers", diff_ids: layers.map(layer => `sha256:${sha(layer)}`) } }));
  for (const bytes of [...layers, config]) writeFileSync(join(blobs, sha(bytes)), bytes);
  writeFileSync(join(image, "manifest.json"), JSON.stringify([{ Config: `blobs/sha256/${sha(config)}`, RepoTags: null, Layers: layers.map(layer => `blobs/sha256/${sha(layer)}`) }]));
  writeFileSync(join(image, "index.json"), "{}");
  execFileSync("tar", ["--format=ustar", "-cf", join(root, "saved.tar"), "-C", image, "blobs", "index.json", "manifest.json"], { env: { ...process.env, COPYFILE_DISABLE: "1" } });
  writeFileSync(join(root, "bin/docker"), `#!/bin/sh\n[ "$*" = "save effect-ci/project" ] || exit 9\n${saves || `cat '${root}/saved.tar'`}\n`);
  chmodSync(join(root, "bin/docker"), 0o755);
  const stored = new Map<string, Buffer>(), manifests = new Map<string, { type: string | undefined; bytes: Buffer }>(), asked: string[] = [], logins = new Set<string | undefined>();
  let part = Buffer.alloc(0);
  const parts = new Map<string, Buffer>();
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    part = Buffer.concat(chunks);
    const url = new URL(request.url!, "http://registry"), path = url.pathname.replace("/v2/account/images/", ""), line = `${request.method} ${path.replace(/[0-9a-f]{64}|(?<=uploads\/)[0-9a-f]{8}/, "…")}`;
    logins.add(request.headers.authorization);
    asked.push(line);
    const status = fails(line, asked.filter(before => before === line).length);
    if (status) return void response.writeHead(status).end("the login is secret-login");
    if (request.method === "HEAD") return void response.writeHead(stored.has(path.slice("blobs/".length)) || keeps.includes(path.slice("blobs/".length)) ? 200 : 404).end();
    if (request.method === "POST") return void response.writeHead(202, { location: `/v2/account/images/blobs/uploads/${sha(randomBytes(9)).slice(0, 8)}?state=1` }).end();
    if (request.method === "PATCH") { parts.set(path, part); return void response.writeHead(202, { location: `${request.url}` }).end(); }
    if (path.startsWith("manifests/")) { manifests.set(path.slice("manifests/".length), { type: request.headers["content-type"], bytes: part }); return void response.writeHead(201).end(); }
    const digest = url.searchParams.get("digest")!, bytes = parts.get(path)!;
    if (`sha256:${sha(bytes)}` !== digest || url.searchParams.get("state") !== "1") return void response.writeHead(400).end();
    stored.set(digest, bytes);
    response.writeHead(201).end();
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const child = spawn("sh", ["-c", pushCommand("project", "tag-1")], { env: { PATH: `${root}/bin:${process.env.PATH}`, HOME: root, TMPDIR: temporary, EFFECT_CI_REGISTRY_USER: "user",
    EFFECT_CI_REGISTRY_PASSWORD: "secret-login", EFFECT_CI_REGISTRY_REPOSITORY: `127.0.0.1:${(server.address() as AddressInfo).port}/account/images` } });
  let output = "";
  child.stdout.on("data", data => { output += data; }); child.stderr.on("data", data => { output += data; });
  const status = await new Promise<number | null>(resolve => child.on("close", resolve));
  assert.doesNotMatch(output, /secret-login/);
  assert.deepEqual(readdirSync(temporary), [], "nothing is left behind");
  return { status, output, stored, manifest: manifests.get("tag-1"), config, asked, logins };
};

const big = Buffer.concat([randomBytes(1_500_000), Buffer.alloc(3_000_001, "x")]), small = Buffer.from("a small layer");

test("an image is pushed as Docker has it, each layer packed with zstd", async t => {
  const { status, output, stored, manifest, config, logins } = await push(t, { layers: [big, small, big] });
  assert.equal(status, 0, output);
  assert.deepEqual([...logins], [`Basic ${btoa("user:secret-login")}`]);
  assert.equal(manifest!.type, "application/vnd.oci.image.manifest.v1+json");
  const written = JSON.parse(manifest!.bytes.toString());
  assert.deepEqual(written.config, { mediaType: "application/vnd.oci.image.config.v1+json", digest: `sha256:${sha(config)}`, size: config.length });
  assert.equal(sha(stored.get(written.config.digest)!), sha(config), "its config, and so its id, is Docker's");
  assert.equal(written.layers.length, 3, "a layer an image has twice stays twice");
  for (const [index, layer] of [big, small, big].entries()) {
    const { mediaType, digest, size } = written.layers[index], bytes = stored.get(digest)!;
    assert.equal(mediaType, "application/vnd.oci.image.layer.v1.tar+zstd");
    assert.equal(size, bytes.length);
    assert.equal(sha(zstdDecompressSync(bytes)), sha(layer));
  }
  assert.match(output, new RegExp(`pushed 2 MB \\(5 MB unpacked\\) in 2 layers: .*\\nsha256:${sha(manifest!.bytes)}\\n`));
});

test("a registry that fails for a moment is asked again; a refusal isn't", async t => {
  const moment = await push(t, { layers: [big], fails: (line, count) => line.startsWith("PATCH") && count === 1 ? 503 : line.startsWith("POST") && count === 1 ? 429 : 0 });
  assert.equal(moment.status, 0, moment.output);
  const refused = await push(t, { layers: [big], fails: line => line.startsWith("POST") ? 401 : 0 });
  assert.equal(refused.status, 1);
  assert.match(refused.output, /Could not push the image: starting an upload: the registry answered 401/);
  assert.equal(refused.manifest, undefined);
});

test("an image Docker couldn't write whole is never pushed", async t => {
  for (const saves of ["echo no such image >&2; exit 1", 'head -c 2000000 "$(dirname "$0")/../saved.tar"', 'cat "$(dirname "$0")/../saved.tar"; exit 1']) {
    const { status, manifest, output } = await push(t, { layers: [big], saves });
    assert.equal(status, 1, saves);
    assert.match(output, /Could not push the image: docker save/);
    assert.equal(manifest, undefined);
  }
});

test("what the registry has isn't sent again", async t => {
  const first = await push(t, { layers: [big] });
  const again = await push(t, { layers: [big], keeps: [...first.stored.keys()] });
  assert.equal(again.status, 0, again.output);
  assert.equal(again.stored.size, 0);
  assert.match(again.output, /, 1 already there/);
});

test("layers Docker hands over packed go as they are", async t => {
  const packed = [gzipSync(big), zstdCompressSync(big), gzipSync(small)];
  const { status, output, stored, manifest } = await push(t, { layers: packed });
  assert.equal(status, 0, output);
  assert.deepEqual(JSON.parse(manifest!.bytes.toString()).layers.map(({ mediaType, digest }: { mediaType: string; digest: string }) => [mediaType.split("+")[1], sha(stored.get(digest)!)]),
    [["gzip", sha(packed[0]!)], ["zstd", sha(packed[1]!)], ["gzip", sha(packed[2]!)]]);
});

test("the checkout has no say in the push", () => {
  assert.match(pushCommand("project", "tag"), /^cd \/ && node /);
  assert.doesNotMatch(readFileSync(new URL("./push-image.ts", import.meta.url), "utf8").split("String.raw`")[1]!.split("\n`")[0]!, /[`]|\$\{/, "the script is passed on as it is written");
});
