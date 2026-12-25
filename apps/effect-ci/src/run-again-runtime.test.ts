// A run left waiting while the host is updated: no answer counts any more, and "Run again" asks again. The host's own Worker,
// Workflow and Objects (Miniflare), restarted under another release with what they stored. Only what the project would do
// is a stand-in: a step that asks one question, by the approval handler every run uses.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import * as CIInternal from "@effect-ci/ci/internal";
import { answerHost } from "./run-answer.test-support.ts";
import { againRunId } from "./run-again.ts";
import { landedRunId, queueRunId } from "./run-ids.ts";
import { runView, type RunEvent } from "./run-view.ts";

const contents = `
  import { DurableObject } from "cloudflare:workers";
  import * as CI from "@effect-ci/ci";
  import { workflowEntrypoint } from "@effect-ci/github-cloudflare";
  import host, { EffectCIWorkflow as Real, Host } from "./standalone-worker.ts";
  import { Branch as RealBranch } from "./branch-object.ts";
  import { endsAfterUpdate } from "./run-again.ts";
  export { Host };
  const hosted = env => ({ ...env, EFFECT_CI_ARTIFACTS_NAMESPACE: "acme-ci", ARTIFACTS: { get: async () => ({
    info: async () => ({ remote: "https://0db135ec469e2f216fcea26426f29755.artifacts.cloudflare.net/git/acme-ci/app.git", defaultBranch: "main" }), [Symbol.dispose]() {} }) } });
  export class Branch extends RealBranch {
    constructor(ctx, env) { super(ctx, hosted(env)); }
    // As once its queue stacked and started it. Its next look at Artifacts is a moment away.
    seed(after, runId) { return this.ctx.storage.put("queue:state", { entries: [{ id: "one", before: "0".repeat(40), after, onto: "0".repeat(40), built: after, runId, lines: [] }], done: [] }); }
    async runs() { return (await this.ctx.storage.get("queue:state")).entries.map(({ runId }) => runId); }
  }
  let containers = 0;
  export class WorkspaceContainer extends DurableObject { constructor(ctx, env) { super(ctx, env); containers++; } }
  const deploy = CI.step("deploy", function* () { yield* (yield* CI.Approval).request({ title: "Ship it?" }); return "shipped"; });
  const Asks = workflowEntrypoint(CI.workflow("release", function* () { return yield* deploy; }), { cache: false });
  export class EffectCIWorkflow extends Real {
    constructor(ctx, env) { super(ctx, hosted(env)); }
    async run(event, step) {
      const stored = event.instanceId.startsWith("quiet") || event.instanceId.includes("-r") || this.env.EFFECT_CI_CLI_VERSION === "1.0.0";
      // Woken by an update with its question open: all of the host's own code.
      if (!stored) return super.run(event, step);
      await endsAfterUpdate(step, this.env.EFFECT_CI_CLI_VERSION, () => this.ctx.exports.EffectCIWorkflow.get(event.instanceId));
      if (event.instanceId.startsWith("quiet")) { await step.waitForEvent("something else", { type: "go", timeout: "1 hour" }); return this.env.EFFECT_CI_CLI_VERSION; }
      return new Asks(this.ctx, this.env).run(event, step);
    }
  }
  export default { async fetch(request, env, context) {
    const { pathname } = new URL(request.url);
    if (pathname === "/op") {
      const { op, id, params, type, commit } = await request.json(), workflow = context.exports.EffectCIWorkflow;
      if (op === "start") await workflow.create({ id, params });
      if (op === "send") await (await workflow.get(id)).sendEvent({ type });
      if (op === "landed") await context.exports.Host.getByName("host").setLanded("app", "main", commit);
      const queue = context.exports.Branch.getByName("app\\nmain");
      if (op === "queue") await queue.seed(commit, id);
      if (op === "queued") return Response.json(await queue.runs());
      if (op === "containers") return Response.json(containers);
      if (op === "status") return Response.json(await workflow.get(id).then(run => run.status(), () => null));
      return Response.json({});
    }
    const access = request.headers.has("cf-access-jwt-assertion") ? { aud: env.EFFECT_CI_ACCESS_AUD } : undefined;
    return host.fetch(request, hosted(env), { access, exports: context.exports, waitUntil: work => context.waitUntil(work), passThroughOnException() {} });
  } };`;

const origin = "https://ci.invalid", words = CIInternal.hostUpdated;
const repository = "https://0db135ec469e2f216fcea26426f29755.artifacts.cloudflare.net/git/acme-ci/app.git";
const commit = (letter: string) => letter.repeat(40);

test("a run that waited while the host was updated takes no answer, says why, and runs again to ask again", { timeout: 180_000 }, async t => {
  const persist = mkdtempSync(join(tmpdir(), "effect-ci-run-again-"));
  const host = await answerHost({ contents, objects: ["Host", "Branch", "WorkspaceContainer"], release: "1.0.0", persist });
  t.after(async () => { await host.runtime.dispose(); rmSync(persist, { recursive: true, force: true }); });
  const op = async (body: object) => (await host.runtime.dispatchFetch(`${origin}/op`, { method: "POST", body: JSON.stringify(body) })).json();
  const ada = await host.visitor({ email: "ada@example.com" }), agent = await host.visitor({ common_name: "agent.access" });
  /** The page's own view, read until `ready`. */
  const view = async (id: string, release: string, ready: (view: ReturnType<typeof runView>) => boolean) => {
    const reader = (await host.runtime.dispatchFetch(`${origin}/runs/${id}/events`, { headers: ada })).body!.pipeThrough(new TextDecoderStream()).getReader();
    for (let text = ""; ;) {
      const { done, value } = await reader.read();
      text += value ?? "";
      const seen = runView(id, text.split("\n").slice(0, -1).map(line => JSON.parse(line) as RunEvent), Date.now(), origin, release);
      if (ready(seen)) { await reader.cancel(); return seen; }
      assert.ok(!done, text);
    }
  };
  const post = async (path: string, who: Record<string, string>, from: Record<string, string> = { "sec-fetch-site": "same-origin" }) => {
    const response = await host.runtime.dispatchFetch(new URL(path, origin).href, { method: "POST", body: JSON.stringify({ decision: "approved" }), headers: { ...who, ...from, origin, "content-type": "application/json" } });
    const text = (await response.text() as string).trim();
    return [response.status, text.startsWith("{") ? JSON.parse(text) : text];
  };
  const ended = async (id: string) => {
    for (let attempt = 0; attempt < 100; attempt++) {
      const status = await op({ op: "status", id }) as { status: string; output?: unknown; error?: { message: string } };
      if (["complete", "errored"].includes(status.status)) return status;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    return assert.fail(`${id} goes on`);
  };
  const asks = async (id: string, release: string) => (await view(id, release, ({ questions }) => questions.length === 1)).questions[0]!;

  const main = (revision: string) => landedRunId("app", "main", revision), start = (id: string, revision: string) =>
    op({ op: "start", id, params: { trigger: "remote", repository, ref: "refs/heads/main", revision } });
  const [page, direct, older] = [commit("a"), commit("b"), commit("c")];
  for (const revision of [page, direct, older]) await start(main(revision), revision);
  const [queued, dropped] = [queueRunId("app", "main", commit("d")), queueRunId("app", "main", commit("f"))];
  for (const [id, revision] of [[queued, commit("d")], [dropped, commit("f")]] as const)
    await op({ op: "start", id, params: { trigger: "remote", repository, ref: "refs/heads/main", revision, queue: { base: "main", position: 1 } } });
  await op({ op: "start", id: "quiet", params: { trigger: "remote", repository, ref: "refs/heads/main", revision: commit("e") } });
  await op({ op: "landed", commit: page });
  const question = await asks(main(page), "1.0.0");
  assert.equal(question.closed, undefined);
  assert.equal((await post(`/runs/${main(page)}/again`, ada))[0], 409, "nothing was updated yet");
  for (const revision of [direct, older]) await asks(main(revision), "1.0.0");
  for (const id of [queued, dropped]) await asks(id, "1.0.0");

  await op({ op: "queue", id: queued, commit: commit("d") });
  await host.update("2.0.0");

  // The page: the words in place of the buttons, and an answer sent anyway counts for nothing.
  assert.equal((await asks(main(page), "2.0.0")).closed, true);
  assert.deepEqual(await post(question.url, ada), [409, words]);
  assert.deepEqual(await post(question.url, agent, {}), [409, words], "nor does one `ci approve` passes on");
  assert.equal((await asks(main(page), "2.0.0")).answeredAt, undefined, "nothing reached the run");

  // Straight to the Workflow: it wakes the run, which ends with the same words.
  await op({ op: "send", id: main(direct), type: await (await import("@effect-ci/github-cloudflare/worker")).approvalEventType((await asks(main(direct), "2.0.0")).url.split("/").at(-1)!.replace(/^(.*)$/, decodeURIComponent)) });
  const woken = await ended(main(direct));
  assert.deepEqual([woken.status, woken.error!.message], ["errored", words]);
  const told = await view(main(direct), "2.0.0", ({ over }) => over);
  assert.deepEqual([told.questions[0]!.answer, told.questions[0]!.closed], [undefined, true], "no yes is recorded");
  assert.equal(await op({ op: "containers" }), 0, "and no Container started");

  // One that waits for nobody goes on.
  await op({ op: "send", id: "quiet", type: "go" });
  assert.deepEqual((await ended("quiet")).output, "2.0.0");

  // Run again: only a person who signed in, in a browser.
  const again = `/runs/${main(page)}/again`, next = againRunId(main(page));
  assert.equal((await post(again, agent))[0], 403);
  assert.equal((await post(again, {}))[0], 401);
  assert.equal((await post(again, ada, { "sec-fetch-site": "cross-site" }))[0], 401);
  assert.equal(await op({ op: "status", id: next }), null);
  assert.deepEqual(await post(again, ada), [200, { run: next }]);
  assert.deepEqual(await post(again, ada), [200, { run: next }], "pressed twice, it is one run");
  assert.equal((await ended(main(page))).error!.message, words);
  const asked = await asks(next, "2.0.0");
  assert.deepEqual([asked.answer, asked.closed], [undefined, undefined], "the old question's answers count for nothing here");
  assert.equal((await post(asked.url, ada))[0], 200);
  assert.equal((await ended(next)).status, "complete");
  assert.equal((await view(next, "2.0.0", ({ over }) => over)).questions[0]!.answer, "Approved by ada@example.com");

  // Main moved on: the older commit is never deployed over it.
  await op({ op: "landed", commit: older });
  await op({ op: "landed", commit: page });
  assert.deepEqual(await post(`/runs/${main(older)}/again`, ada), [409, `${page.slice(0, 7)} landed on main since, so this older commit doesn't run again`]);

  // The merge queue's: nothing waits for it, so nothing could land. Still in the queue, its push follows the new run.
  assert.deepEqual(await post(`/runs/${dropped}/again`, ada), [409, "This commit isn't in main's queue any more: push it again"]);
  assert.deepEqual(await post(`/runs/${queued}/again`, ada), [200, { run: againRunId(queued) }]);
  assert.deepEqual(await op({ op: "queued" }), [againRunId(queued)]);
  assert.equal((await ended(queued)).error!.message, words);
  assert.equal((await asks(againRunId(queued), "2.0.0")).closed, undefined);
});
