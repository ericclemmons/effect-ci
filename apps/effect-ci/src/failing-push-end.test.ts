// `git push` of a commit whose run fails, against the host's own event stream (github-cloudflare's worker.ts). The Workflow is
// a stand-in that does what Cloudflare does: `subscribe` never hands out the run's last event, while `status` knows it at once.
import assert from "node:assert/strict";
import test from "node:test";
import { lastStep, worker, type WorkerEnvironment } from "@effect-ci/github-cloudflare/worker";
import { checkEndStep } from "./git-endpoint.ts";
import { setup } from "./git-host.test-support.ts";

/** Pushes a branch whose run fails, and says how long after its check's line the push ended. `gap`: from the run's last step to its end. */
const failingPush = async (t: test.TestContext, last: string, gap: number) => {
  let over = false;
  const at = () => Date.now(), sent = [
    { eventId: 1, type: "step_completed", stepName: `${checkEndStep("test")}-1`, timestamp: at(), output: { check: "test", result: "failed", failure: { exitCode: 1, lines: ["✖ a poster is a PNG"], target: "test" } } },
    { eventId: 2, type: "step_completed", stepName: `${last}-1`, timestamp: at() },
  ];
  const instance = {
    status: async () => over ? { status: "errored", error: { name: "Error", message: "Command failed (1): npm test" } } : { status: "running" },
    subscribe: async ({ cursor = 0 } = {}) => {
      const left = sent.filter(({ eventId }) => eventId > cursor);
      if (!over) setTimeout(() => { over = true; }, gap);
      return { next: () => left.length ? Promise.resolve({ done: false, value: left.shift() }) : new Promise(() => {}), [Symbol.dispose]() {} };
    },
  };
  let started = false;
  const workflow = { create: async () => { started = true; }, get: async () => { if (!started) throw Error("not found"); return instance; } };
  const application = worker({ workflow: () => workflow as unknown as Workflow });
  const { commit, push, close } = await setup({ pollMs: 2000, runs: { workflow: () => workflow,
    events: async (id, cursor) => application.fetch(new Request(`https://ci.invalid/runs/${id}/events${cursor === undefined ? "" : `?cursor=${cursor}`}`,
      { headers: { authorization: "Bearer fixture" } }), { EFFECT_CI_API_TOKEN: "fixture" } as WorkerEnvironment) } });
  t.after(close);
  commit("a poster");
  let failed = 0;
  const pushed = push("HEAD:refs/heads/posters");
  const poll = setInterval(() => { if (over && !failed) failed = Date.now(); }, 5);
  const { output, status } = await pushed;
  clearInterval(poll);
  assert.equal(status, 0, "a failed branch is stored all the same");
  assert.match(output, /× test: failed \(exit 1\)[^]*✗ posters \w{7}: checks failed: test/, output);
  assert.equal(output.match(/checks failed/g)?.length, 1, output);
  t.diagnostic(`the push ended ${Date.now() - failed} ms after its run`);
  return Date.now() - failed;
};

test("a push whose run failed ends with its run, though Cloudflare hasn't handed out the run's last event", { timeout: 60_000 }, async t => {
  const ms = await failingPush(t, lastStep, 50);
  assert.ok(ms < 2000, `it took ${ms} ms`);
});

test("one whose last step nobody knows, or that ends late, waits for no second stream", { timeout: 60_000 }, async t => {
  const ms = await failingPush(t, "something else", 1000);
  assert.ok(ms < 5000, `it took ${ms} ms`);
});
