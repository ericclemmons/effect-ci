// How a change gets onto main, as ../domain/landing says it. People own that folder: when this fails, the code is wrong, not the scene.
// The scenes and rules are held against the host's real queue, rebase and push handling (../models/landing/world.ts plays the outside).
import assert from "node:assert/strict";
import test from "node:test";
import { scenes as withAQueue, withoutAQueue } from "../domain/landing/scenes.ts";
import { host } from "../models/landing/host.ts";
import { judge } from "../models/landing/judge.ts";
import { eventsOf, recorded } from "../models/landing/log.ts";
import { model } from "../models/landing/model.ts";
import { inAnyOrder } from "../models/landing/orders.ts";
import { asTheModelDoes, playScene, whileThingsGoWrong } from "../models/landing/play.ts";
import { everyState } from "../models/landing/walk.ts";

for (const [scenes, queue] of [[withAQueue, true], [withoutAQueue, false]] as const) for (const scene of scenes) test(scene.name, async (t) => {
  assert.deepEqual(await playScene(scene, model({ queue })), [], "the model");
  assert.deepEqual(await playScene(scene, host({ queue })), [], "the host");
  const { tried, failed } = await whileThingsGoWrong(scene, host, queue);
  assert.deepEqual(failed, [], "the host, while things go wrong");
  t.diagnostic(`the same after each of ${tried} failures and restarts`);
});

test("the rules hold in 3,000 random orders of pushes, checks, failures and restarts", async () => assert.deepEqual(await inAnyOrder(3000), []));
test("… and in 3,000 more with pushes around the host, nothing gets onto main unchecked", async () => assert.deepEqual(await inAnyOrder(3000, { aroundTheHost: true }), []));
test("… and in 3,000 more without a queue: what fails is on main, and never ships", async () => assert.deepEqual(await inAnyOrder(3000, { queue: false }), []));
test("the host does what the model does, in 1,000 random orders with a queue and 500 without", async () => {
  assert.deepEqual(await asTheModelDoes(host, { runs: 1000, queue: true }), undefined);
  assert.deepEqual(await asTheModelDoes(host, { runs: 500, queue: false }), undefined);
});
test("the rules agree with each other: the model keeps them all in every state two changes can reach", (t) => {
  const { states, wrong } = everyState(["login", "search"]);
  assert.deepEqual(wrong, []);
  t.diagnostic(`${states} states`);
});
test("a real run's log keeps the rules, and one that lost a deploy doesn't", () => {
  assert.deepEqual(judge(eventsOf(recorded)).broken, []);
  assert.deepEqual(judge(eventsOf(recorded.filter((line) => !/ b .*on main: /.test(line)))).broken, ["What landed and passed has shipped"]);
});
