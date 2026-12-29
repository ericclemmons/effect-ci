// A sketch: landing as typed Alchemy code (../domain/landing-typed), held against its own model, today's host, and a log of a real run.
// An older host: LANDING_SRC=<its checkout>/apps/effect-ci/src node models/landing-typed/show.ts host
import assert from "node:assert/strict";
import test from "node:test";
import { scenes } from "../domain/landing-typed/scenes.ts";
import { host } from "../models/landing-typed/host.ts";
import { playTests, testsFrom, walkMachine, walkModel } from "../models/landing-typed/graph/walk.ts";
import { eventsOf, recorded } from "../models/landing-typed/log.ts";
import { model } from "../models/landing-typed/model.ts";
import { inAnyOrder, judge, playScene, playSceneWithRestarts } from "../models/landing-typed/play.ts";

for (const scene of scenes) test(scene.name, async () => {
  assert.deepEqual(await playScene(scene, model()), [], "the model");
  assert.deepEqual(await playScene(scene, host()), [], "the host");
  assert.deepEqual((await playSceneWithRestarts(scene, host)).wrong, [], "the host, restarted after every call");
});
test("the rules hold in 1,000 random orders", async () => {
  const model_ = await inAnyOrder(model, { runs: 300, restarts: false }), host_ = await inAnyOrder(host, { runs: 1000, restarts: true });
  for (const { shortest, neverHappened } of [model_, host_]) { assert.equal(shortest?.lines.join("\n"), undefined); assert.deepEqual(neverHappened, []); }
});
test("a real run's log keeps the rules, and one that lost a deploy doesn't", () => {
  assert.deepEqual(judge(eventsOf(recorded)).broken, []);
  assert.deepEqual(judge(eventsOf(recorded.filter((line) => !/ b .*on main: /.test(line)))).broken, ["What landed is deployed"]);
});
test("a plain state machine is the same graph, and its paths are tests for the host", async () => {
  const two = ["login", "search"];
  assert.deepEqual([walkMachine(two).length, walkModel(two).length], [39, 39]);
  for (const trouble of [undefined, "restart", "fails", "answer lost"] as const) assert.deepEqual((await playTests(testsFrom(two), host, trouble)).wrong, []);
});
