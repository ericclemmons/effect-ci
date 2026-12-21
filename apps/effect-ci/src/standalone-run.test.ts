import assert from "node:assert/strict";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { planProgram } from "./plan-runtime.ts";

// The host's real run (EffectCIWorkflow), from its plan to its checks. Only the platform is
// simulated: the Workflow's steps, and Containers that pass every command.
const require = createRequire(import.meta.url);
const plugin = await realpath(new URL("../node_modules/@cloudflare/vite-plugin", import.meta.url));
const { build } = require(require.resolve("esbuild", { paths: [plugin] }));
const directory = await mkdtemp(join(tmpdir(), "effect-ci-run-"));
await build({
  entryPoints: [new URL("standalone-worker.ts", import.meta.url).pathname], outfile: join(directory, "worker.mjs"),
  bundle: true, format: "esm", platform: "node", target: "esnext", conditions: ["workerd", "import"],
  plugins: [{ name: "platform-fixture", setup(b: any) {
    b.onResolve({ filter: /^cloudflare:workers$/ }, () => ({ path: "workers", namespace: "fixture" }));
    b.onResolve({ filter: /repo-browser\/dist\/page\.txt$/ }, () => ({ path: "page", namespace: "fixture" }));
    b.onLoad({ filter: /.*/, namespace: "fixture" }, ({ path }: any) => path === "page" ? { loader: "text", contents: "{}" } : { contents: `
      export class DurableObject { constructor(ctx,env){this.ctx=ctx;this.env=env;} }
      export class WorkerEntrypoint extends DurableObject {}
      export class WorkflowEntrypoint extends DurableObject {}
      export const env = {}; export const exports = {};
    ` });
  } }],
});
const { EffectCIWorkflow } = await import(pathToFileURL(join(directory, "worker.mjs")).href);
test.after(() => rm(directory, { recursive: true, force: true }));

const example = new URL("../../../examples/supersede-by-inputs/", import.meta.url);
const image = "image-0123456789ab";

/** Runs `payload`; `planFails`, its planning command does. Which Containers started, and which were released. */
const run = async (payload: object, planFails = false) => {
  const started = new Set<string>(), released = new Set<string>(), calls: string[] = [], background: Promise<unknown>[] = [];
  const plan = JSON.stringify(await planProgram(await import(new URL(".agents/ci.ts", example).href), [], example.pathname));
  const container = (name: string) => new Proxy({}, { get: (_, method: string) => method === "then" ? undefined : async (...args: any[]) => {
    calls.push(`${name} ${method}`);
    if (method === "release") { released.add(name); return; }
    if (["checkout", "startFork", "checkoutFork", "execute", "launchCheck"].includes(method)) started.add(name);
    if (method === "checkout" || method === "commitLive") return { id: "live:1", name: "checkout", size: 0, checkout: true };
    if (method === "claimLineage") return true;
    if (method === "execute") return { exitCode: 0, stdout: "", stderr: "" };
    if (method === "readFile") return String(args[0]).includes("effect-ci-plan") || String(args[0]).includes(".git/") ? plan : undefined;
    return undefined;
  } });
  const object = new Proxy({}, { get: (_, method: string) => method === "then" ? undefined : async () => method === "acquire" ? true : undefined });
  const exports = new Proxy({}, { get: (_, name: string) => ({ getByName: (id: string) => name === "WorkspaceContainer" ? container(id) : object, idFromName: (id: string) => id }) });
  const ctx = { exports, waitUntil: (p: Promise<unknown>) => { background.push(p); } };
  const environment = { WorkspaceContainer: { getByName: container, idFromName: (id: string) => id, get: container }, EFFECT_CI_CLI_VERSION: "1.2.3" };
  const step = { do: async (_: string, a: any, b?: any) => (b ?? a)({ attempt: 1 }),
    waitForEvent: async () => ({ payload: { exitCode: planFails ? 1 : 0, stdout: "", stderr: "" } }) };
  let failure: unknown;
  try {
    await new EffectCIWorkflow(ctx, environment).run({ instanceId: "run-1", timestamp: new Date(), payload: {
      trigger: "remote", repository: "https://example.invalid/app.git", revision: "a".repeat(40), ...payload } }, step);
  } catch (error) { failure = error; }
  await Promise.all(background);
  return { started: [...started].sort(), released: [...released].sort(), failure, calls };
};

test("a run in a CI.image runs its checks, and each of its Containers is released, like any run's", async () => {
  for (const [payload, name] of [[{}, "run-1"], [{ image }, `run-1:${image}`]] as const) {
    const { started, released, failure, calls } = await run(payload);
    assert.equal(failure, undefined, `${name}: ${failure}\n${calls.join("\n")}`);
    assert.deepEqual(started, [name, `${name}:step=check-a`, `${name}:step=check-b`]);
    assert.deepEqual(released, started);
  }
});

test("a run that fails before its checks releases the Container that planned it, as pushed or in a CI.image", async () => {
  for (const [payload, name] of [[{}, "run-1"], [{ image }, `run-1:${image}`]] as const) {
    const { started, released, failure } = await run(payload, true);
    assert.match(String(failure), /./, "the run fails");
    assert.deepEqual([started, released], [[name], [name]]);
  }
});
