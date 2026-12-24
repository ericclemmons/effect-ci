import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";

const require = createRequire(import.meta.url);
const plugin = realpathSync(new URL("../node_modules/@cloudflare/vite-plugin", import.meta.url));
const { build } = require(require.resolve("esbuild", { paths: [plugin] }));
const { Miniflare } = require(require.resolve("miniflare", { paths: [plugin] }));

// The host's approval route, over a real Workflow that asks as github-cloudflare's approval handler does.
// Its own stream, but one that never says how a run ended, as Cloudflare's can for minutes after the end.
const worker = `
  import { WorkflowEntrypoint } from "cloudflare:workers";
  import { worker, approvalEventType } from "@effect-ci/github-cloudflare/worker";
  export class Run extends WorkflowEntrypoint {
    async run({ instanceId }, step) {
      const answers = [];
      for (const name of ["deploy", "announce"]) {
        const requestId = "ci:" + name + ":" + name;
        await step.do("approval:request:" + name + ":" + name, async () => ({ approval: { requestId, stepId: name, title: name + "?", path: "runs/" + instanceId + "/approvals/" + encodeURIComponent(requestId) } }));
        const { decision, actor } = (await step.waitForEvent("approval:" + name + ":" + name, { type: await approvalEventType(requestId), timeout: "1 minute" })).payload;
        await step.do("approval:answered:" + name + ":" + name, async () => ({ answered: { requestId, decision, actor } }));
        answers.push(decision);
      }
      return answers;
    }
  }
  const host = worker({ workflow: environment => environment.RUN });
  export default { async fetch(request, env, context) {
    const { pathname } = new URL(request.url);
    if (pathname === "/start") { await env.RUN.create({ id: "run-1" }); return new Response(); }
    if (pathname === "/status") return Response.json(await (await env.RUN.get("run-1")).status());
    if (!pathname.startsWith("/late")) return host.fetch(request, env, context);
    const url = new URL(request.url);
    url.pathname = pathname.slice("/late".length);
    return worker({ workflow: () => ({ get: async id => {
      const run = await env.RUN.get(id);
      return { status: () => run.status(), subscribe: async options => {
        const events = await run.subscribe(options);
        return { next: async () => { const event = await events.next(); return event.done || event.value.type === "workflow_completed" ? scheduler.wait(60_000) : event; }, [Symbol.dispose]: () => events[Symbol.dispose]() };
      } };
    } }) }).fetch(new Request(url, request), env, context);
  } };`;

test("a second answer to a question gets a true reply while the run goes on, and never answers the next question", { timeout: 60_000 }, async t => {
  const bundle = await build({ stdin: { contents: worker, resolveDir: new URL(".", import.meta.url).pathname, loader: "ts" },
    bundle: true, write: false, format: "esm", target: "esnext", conditions: ["workerd", "import"], external: ["cloudflare:*", "node:*"] });
  const runtime = new Miniflare({ workers: [{ config: { name: "approval-answer", compatibilityDate: "2026-10-07", compatibilityFlags: ["nodejs_compat"],
    manifest: { mainModule: "index.js", modules: { "index.js": { type: "esm", contents: bundle.outputFiles[0].text } } },
    exports: { Run: { type: "workflow", name: "approval-answer" } },
    env: { EFFECT_CI_API_TOKEN: { type: "text", value: "fixture" }, RUN: { type: "workflow", name: "approval-answer", worker: "approval-answer", exportName: "Run" } },
  } }] });
  t.after(() => runtime.dispose());
  const answer = async (name: string, decision: string, email = "ada@example.com") => {
    const response = await runtime.dispatchFetch(`https://ci.invalid/runs/run-1/approvals/${encodeURIComponent(`ci:${name}:${name}`)}`, { method: "POST", body: JSON.stringify({ decision }),
      headers: { authorization: "Bearer fixture", origin: "https://ci.invalid", "content-type": "application/json", "cf-access-authenticated-user-email": email } });
    return [response.status, (await response.text()).trim()];
  };
  await (await runtime.dispatchFetch("https://ci.invalid/start")).text();
  const status = async () => await (await runtime.dispatchFetch("https://ci.invalid/status")).json() as { status: string; output: unknown };
  assert.deepEqual(await answer("deploy", "approved"), [200, "Release approved. You can close this tab."]);
  // At the same moment: told who was first.
  assert.deepEqual(await answer("deploy", "approved", "grace@example.com"), [409, "ada@example.com approved this before; this answer changed nothing."]);
  // Beyond what two clocks may differ by.
  await new Promise(resolve => setTimeout(resolve, 1500));
  assert.deepEqual(await answer("deploy", "rejected"), [409, "ada@example.com approved this before; this answer changed nothing."]);
  assert.notEqual((await status()).status, "complete");
  assert.deepEqual(await answer("announce", "rejected"), [200, "Release rejected. You can close this tab."]);
  while (!["complete", "errored"].includes((await status()).status)) await new Promise(resolve => setTimeout(resolve, 50));
  assert.deepEqual((await status()).output, ["approved", "rejected"]);

  const events = async (path: string) => (await runtime.dispatchFetch(`https://ci.invalid${path}`, { headers: { authorization: "Bearer fixture" } })).body!.pipeThrough(new TextDecoderStream());
  const lines = async (path: string) => (await new Response((await events(path)).pipeThrough(new TextEncoderStream())).text()).trim().split("\n").map(line => JSON.parse(line));
  const all = await lines("/runs/run-1/events"), end = all.pop(), last = all.at(-1);
  assert.equal(end.type, "workflow_completed");
  // Some time after the run: the end the stream makes up has the run's time, not this one.
  await new Promise(resolve => setTimeout(resolve, 1000));
  assert.deepEqual(await lines("/late/runs/run-1/events"), [...all, { type: "workflow_completed", instanceId: "run-1", timestamp: last.timestamp, output: ["approved", "rejected"] }]);
  // From the last event on it has nothing to send, so no time to give: it stays silent, longer than the 10 s it once waited.
  const reader = (await events(`/late/runs/run-1/events?cursor=${last.eventId}`)).getReader();
  assert.equal(await Promise.race([reader.read(), new Promise(resolve => setTimeout(resolve, 11_000, "silent"))]), "silent");
  await reader.cancel();
});
