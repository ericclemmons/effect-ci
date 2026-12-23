// Someone stops a run in Cloudflare's dashboard, as the no to its question. The Workflows, `ci push` and the Git
// endpoint are real; the Container is a stand-in. A stopped run runs no more code and may take its event stream with
// it, so only the run itself says how it ended: `ci push` must never end as if it passed.
import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import test from "node:test";
import { git, setup } from "./git-host.test-support.ts";

const require = createRequire(import.meta.url);
const plugin = realpathSync(new URL("../node_modules/@cloudflare/vite-plugin", import.meta.url));
const { build } = require(require.resolve("esbuild", { paths: [plugin] }));
const { Miniflare } = require(require.resolve("miniflare", { paths: [plugin] }));

const worker = `
  import { DurableObject } from "cloudflare:workers";
  import * as CI from "@effect-ci/ci";
  import { workflowEntrypoint } from "@effect-ci/github-cloudflare";
  import { worker } from "@effect-ci/github-cloudflare/worker";
  import { build, deploy, lint } from "../../../examples/notifications/.agents/ci.ts";
  export class Log extends DurableObject {
    async add(line) { await this.ctx.storage.put("log", [...await this.all(), line]); }
    async all() { return await this.ctx.storage.get("log") ?? []; }
  }
  export class WorkspaceContainer extends DurableObject {
    async claimLineage() { return false; } async hasForkCheckout() { return false; } async startFork() {} async checkoutFork() {} async checkout() {}
    async exists() { return true; } async readFile() { return "{}"; } async getImageIdentity() {} async taskCachePaths() { return []; }
    async commitLive(name) { return { id: "live:" + name, name, size: 0 }; } async checkpoint(name) { return { id: name, name, size: 1 }; } async restore() {} async stop() {}
    async execute(command) {
      await this.ctx.exports.Log.getByName("log").add(command);
      if (command === "hang") await new Promise(() => {});
      return { exitCode: 0, stdout: "", stderr: "" };
    }
  }
  const hang = CI.step("slow", function* () { yield* (yield* CI.workspace).exec("hang"); });
  export class EffectCIWorkflow extends workflowEntrypoint((_, { says }) => CI.workflow("ci", function* () {
    if (says === "hang") return yield* hang;
    yield* CI.all([lint, build]);
    if (says === "ask") yield* deploy;
  }), { cache: false, notificationChannels: () => ({}) }) {}
  const host = worker({ workflow: env => env.RUNS });
  export default { async fetch(request, env, ctx) {
    if (new URL(request.url).pathname !== "/op") return host.fetch(request, env, ctx);
    const { op, id, params } = await request.json();
    if (op === "create") await env.RUNS.create({ id, params });
    if (op === "terminate") await (await env.RUNS.get(id)).terminate();
    if (op === "log") return Response.json(await ctx.exports.Log.getByName("log").all());
    return Response.json(op === "status" ? await (await env.RUNS.get(id)).status() : {});
  } };`;

test("a run stopped from outside is never a pass to `ci push`: on main, on a branch, with a question or without, and when nobody can say how it ended", { timeout: 240_000 }, async t => {
  const bundle = await build({ stdin: { contents: worker, resolveDir: import.meta.dirname, loader: "ts" }, bundle: true, write: false, format: "esm", target: "esnext", conditions: ["workerd", "import"],
    external: ["cloudflare:*", "node:*"], alias: Object.fromEntries(["discord", "slack", ""].map(name => [name ? `effect-ci/${name}` : "effect-ci", new URL(`../../../packages/ci/src/${name || "index"}.ts`, import.meta.url).pathname])) });
  const runtime = new Miniflare({ workers: [{ config: { name: "stopped-run", compatibilityDate: "2026-10-07", compatibilityFlags: ["nodejs_compat"],
    manifest: { mainModule: "index.js", modules: { "index.js": { type: "esm", contents: bundle.outputFiles[0].text } } },
    exports: { EffectCIWorkflow: { type: "workflow", name: "stopped-run" }, Log: { type: "durable-object", storage: "sqlite" }, WorkspaceContainer: { type: "durable-object", storage: "sqlite" } },
    env: { EFFECT_CI_API_TOKEN: { type: "text", value: "push-token" }, RUNS: { type: "workflow", name: "stopped-run", worker: "stopped-run", exportName: "EffectCIWorkflow" } } } }] });
  t.after(() => runtime.dispose());
  const call = async (op: string, id?: string, params?: unknown): Promise<any> => (await runtime.dispatchFetch("https://ci.invalid/op", { method: "POST", body: JSON.stringify({ op, id, params }) })).json();
  const created: string[] = [];
  let unanswerable = false;
  const context = await setup({ calls: true, runs: {
    workflow: file => ({
      create: async ({ id, params }: { id: string; params: { repository: string; revision: string; ref: string; queue?: object } }) => {
        // file.txt says what the last of its runs does: main's queue only checks.
        await call("create", id, { ...params, says: params.queue ? "" : file(params.repository, params.revision).split(" ")[0] });
        created.push(id);
      },
      get: async (id: string) => {
        if (!created.includes(id)) throw Error("instance.not_found");
        return { status: async () => { if (unanswerable) throw Error("Workflows is down"); return call("status", id); } };
      },
    }),
    events: async (id, cursor) => runtime.dispatchFetch(`https://ci.invalid/runs/${id}/events${cursor === undefined ? "" : `?cursor=${cursor}`}`, { headers: { authorization: "Bearer push-token" } }),
  } });
  t.after(context.close);
  const { work, port, dir, commit, run, storageHead } = context;
  const env = { PATH: process.env.PATH!, HOME: dir, GIT_CONFIG_GLOBAL: join(dir, "gitconfig"), EFFECT_CI_NO_LOCAL: "1", EFFECT_CI_REMOTE_URL: `http://127.0.0.1:${port}`, EFFECT_CI_REMOTE_TOKEN: "push-token", GITHUB_ACTIONS: "true" };
  const cli = join(import.meta.dirname, "../../../packages/cli/src/effect-ci.ts");
  commit("first");
  assert.equal((await run(work, ["push", `http://127.0.0.1:${port}/git/app.git`, "main"])).status, 0);
  git(work, "remote", "add", "cloudflare", `http://127.0.0.1:${port}/git/app.git`);

  /** Pushes a commit, and stops its last run once `ci push` shows `until`. */
  const stopped = async (message: string, until: RegExp, stop = (): Promise<unknown> => call("terminate", created.at(-1))) => {
    const sha = commit(message);
    let stopping: Promise<unknown> | undefined;
    const { status, output } = await run(work, [cli, "push", "--format=text"], { command: process.env.EFFECT_CI_CLI_NODE ?? process.execPath, env, timeout: 60_000, onOutput: output => {
      if (stopping || !until.test(output)) return;
      stopping = stop();
    } });
    await stopping;
    assert.notEqual(status, 0, output);
    return { sha, short: sha.slice(0, 7), output };
  };
  // Before, this ended with exit 0 and "deploy waits for an answer" four times in six.
  for (let n = 1; n <= 8; n++) {
    const { sha, short, output } = await stopped(`ask ${n}`, /ci approve/);
    assert.match(output, new RegExp(`remote: effect-ci: deploy was not approved: its run was stopped *\nremote: effect-ci: ✗ ${short} on main: checks failed`));
    assert.doesNotMatch(output, /waits for an answer|still running [1-9]/);
    assert.equal(storageHead("refs/heads/main"), sha, "main stays where it landed");
  }
  assert.match((await stopped("hang 1", /on main: run /)).output, /its run was stopped before it ended *\nremote: effect-ci: ✗ \w{7} on main: checks failed/);

  git(work, "switch", "--quiet", "-c", "release");
  assert.match((await stopped("ask on a branch", /ci approve/)).output, /deploy was not approved: its run was stopped *\nremote: effect-ci: ✗ release \w{7}: checks failed/);
  assert.match((await stopped("hang on a branch", /release \w{7}: run /)).output, /its run was stopped before it ended *\nremote: effect-ci: ✗ release \w{7}: checks failed/);
  assert.match((await stopped("ask while the platform is down", /ci approve/, async () => { unanswerable = true; })).output,
    /✗ release \w{7}: couldn't ask its run how it ended, so this isn't a pass: http/);
  assert.ok(!(await call("log")).some((command: string) => command.includes("deployed")), "nothing was deployed");
});
