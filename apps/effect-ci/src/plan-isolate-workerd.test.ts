// The plan sandbox (plan-isolate.ts) in real workerd (Miniflare's Worker Loader): this repository's
// own .agents/ci.ts and every example must plan there. One that doesn't costs its host a plan
// Container and a checkout on every push (4-9 s, #889), so it fails here instead.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test, { after, before } from "node:test";
import * as CIInternal from "@effect-ci/ci/internal";
import { plannedChecks } from "./standalone-program.ts";

const require = createRequire(import.meta.url);
const pluginPath = await realpath(new URL("../node_modules/@cloudflare/vite-plugin", import.meta.url));
const { Miniflare } = require(require.resolve("miniflare", { paths: [pluginPath] }));
const { build } = require(require.resolve("esbuild", { paths: [pluginPath] }));
const repository = fileURLToPath(new URL("../../../", import.meta.url));

// Reads the project on disk through the test's own service, as the host reads the pushed commit.
const worker = `
import { planInIsolate } from "./plan-isolate.ts";
export default { async fetch(request, env) {
  const { project, ...options } = await request.json();
  const read = async path => {
    const response = await fetch("http://files/" + encodeURIComponent(project) + "/" + encodeURIComponent(path));
    if (response.status === 404) return { absent: true };
    return response.headers.get("kind") === "dir" ? { dir: await response.json() } : { file: new Uint8Array(await response.arrayBuffer()) };
  };
  return Response.json(await planInIsolate({ loader: env.LOADER, read, goals: [], cwd: "/workspace/repository", ...options }));
} };`;

let host: { dispatchFetch: (url: string, init: RequestInit) => Promise<Response>; dispose: () => Promise<void> };
before(async () => {
  const { outputFiles } = await build({
    stdin: { contents: worker, resolveDir: fileURLToPath(new URL(".", import.meta.url)), sourcefile: "plan-probe.ts", loader: "ts" },
    bundle: true, write: false, format: "esm", target: "esnext", external: ["cloudflare:workers", "node:*"],
  });
  host = new Miniflare({ workers: [{ config: { name: "plan-probe", compatibilityDate: "2026-10-07", compatibilityFlags: ["nodejs_compat"],
    env: { LOADER: { type: "worker-loader" } },
    manifest: { mainModule: "index.js", modules: { "index.js": { type: "esm", contents: outputFiles[0].text } } } },
    dev: { outboundService: { type: "fetcher", handler: async (request: Request) => commitFile(request.url) } } }] });
});
after(() => host?.dispose());

const commitFile = (url: string) => {
  const [project, path] = new URL(url).pathname.slice(1).split("/").map(decodeURIComponent) as [string, string];
  const file = join(project, path);
  if (!existsSync(file)) return new Response(null, { status: 404 });
  return statSync(file).isDirectory()
    ? Response.json(readdirSync(file).filter(name => name !== "node_modules"), { headers: { kind: "dir" } })
    : new Response(readFileSync(file));
};
type Planned = { planned?: { plan: { plan: { nodes: ReadonlyArray<{ id: string; condition?: unknown }> }; error?: { message: string } }; targets: Record<string, string> };
  goals: ReadonlyArray<string>; reads: ReadonlyArray<string>; dirs: ReadonlyArray<string>; refused?: string; timings?: unknown };
const plan = async (project: string, options: { event?: { name: string; ref?: string }; image?: string } = {}) =>
  (await host.dispatchFetch("http://host/", { method: "POST", body: JSON.stringify({ project, ...options }) })).json() as Promise<Planned>;

const push = { name: "push", ref: "refs/heads/main" };

const event = CIInternal.eventFromName("push", { provider: "cloudflare", ref: push.ref });
const dockerfile = ".agents/ci/deploy-host.Dockerfile";
const image = CIInternal.dockerfileImageName(join(repository, dockerfile));

test("this repository's own ci.ts plans in the sandbox, in the image its landed push deploys from", async () => {
  // Outside that image, a landed main push asks for it by the commit's own Dockerfile (host-images.ts).
  const asked = await plan(repository, { event: push });
  assert.equal(asked.refused, undefined);
  assert.equal(asked.planned!.plan.error?.message, new CIInternal.ImageRequiredError(dockerfile, image, "default").message);
  assert.ok(asked.reads.includes(dockerfile), "a changed Dockerfile plans again");
  // In it, the plan has its checks.
  const result = await plan(repository, { event: push, image });
  assert.equal(result.refused, undefined);
  const checks = plannedChecks(result.planned, [], event)!.map(check => check.stepId);
  assert.ok(checks.includes("check") && checks.includes("deploy host"), checks.join(", "));
});

test("a branch push that skips the step with an image plans its checks in the default image", async () => {
  const branch = { name: "push", ref: "refs/heads/work" };
  const result = await plan(repository, { event: branch });
  assert.equal(result.refused, undefined);
  assert.equal(result.planned!.plan.error, undefined);
  const checks = plannedChecks(result.planned, [], CIInternal.eventFromName("push", { provider: "cloudflare", ref: branch.ref }))!.map(check => check.stepId);
  assert.ok(checks.includes("check") && !checks.includes("deploy host"), checks.join(", "));
});

const examples = readdirSync(join(repository, "examples")).filter(name => existsSync(join(repository, "examples", name, ".agents/ci.ts")));
for (const name of examples)
  test(`examples/${name} plans in the sandbox`, async () => {
    const result = await plan(join(repository, "examples", name), { event: push });
    assert.equal(result.refused, undefined);
    // Its CI.image is asked for before it plans; in that image it plans.
    const asked = /CI_IMAGE_REQUIRED: .*"(image-[a-f0-9]+)"/.exec(result.planned!.plan.error?.message ?? "")?.[1];
    const planned = asked ? await plan(join(repository, "examples", name), { event: push, image: asked }) : result;
    assert.equal(planned.planned?.plan.error, undefined);
  });
