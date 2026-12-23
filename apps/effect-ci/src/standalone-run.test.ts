import assert from "node:assert/strict";
import test from "node:test";
import { image, run } from "./standalone-run.test-support.ts";

test("a run in a CI.image runs its checks, and each of its Containers is released, like any run's", async () => {
  for (const [payload, name] of [[{}, "run-1"], [{ image, imageRef: image }, `run-1:${image}`]] as const) {
    const { started, released, failure, calls } = await run(payload);
    assert.equal(failure, undefined, `${name}: ${failure}\n${calls.join("\n")}`);
    assert.deepEqual(started, [name, `${name}:step=check-a`, `${name}:step=check-b`]);
    assert.deepEqual(released, started);
  }
});

test("a run that fails before its checks releases the Container that planned it, as pushed or in a CI.image", async () => {
  for (const [payload, name] of [[{}, "run-1"], [{ image, imageRef: image }, `run-1:${image}`]] as const) {
    const { started, released, failure } = await run(payload, { planFails: true });
    assert.match(String(failure), /./, "the run fails");
    assert.deepEqual([started, released], [[name], [name]]);
  }
});

test("a run whose plan failed, is cut off or is missing starts no check, landed, queued or on a branch", async () => {
  const nodes = [{ id: "check-a", target: "checkA", dependencies: [], after: [] }];
  const partial = JSON.stringify({ plan: { ok: false, error: { code: "CI_WORKFLOW_FAILED", message: "CI.when expects a step" }, plan: { nodes } } });
  for (const payload of [{ ref: "refs/heads/main" }, { ref: "refs/heads/effect-ci-queue/main/abc", queue: { base: "main" } }, { ref: "refs/heads/feature" },
    { ref: "refs/heads/main", schedule: { cron: "* * * * *", scheduledTime: 0 } }])
    for (const [plan, why] of [[partial, /no check ran: CI\.when expects a step/], [partial.slice(0, -20), /no check ran: it gave no answer/], ["", /no check ran: it gave no answer/]] as const) {
      const { started, failure } = await run(payload, { plan: () => plan });
      assert.match(String(failure), why, JSON.stringify(payload));
      assert.deepEqual(started, ["run-1"]);
    }
});

test("a run ends only once its checks' Containers stopped, though no check waits for that", async () => {
  let stopped = 0;
  const { failure, started } = await run({ ref: "refs/heads/feature" }, { store: { release: async () => { await new Promise(resolve => setTimeout(resolve, 200)); stopped++; } } });
  assert.equal(failure, undefined, String(failure));
  assert.ok(stopped > 0);
  assert.equal(stopped, started.filter(name => name.includes(":step=")).length);
});
