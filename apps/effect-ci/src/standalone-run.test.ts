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
