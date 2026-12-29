// How a change gets onto main, as ../domain/landing says it. People own that folder: when this fails, the code is wrong, not the scene.
// The scenes and rules are held against the host's real queue, rebase and push handling (../models/landing/world.ts plays the outside).
import assert from "node:assert/strict";
import test from "node:test";
import { scenes, withoutAQueue } from "../domain/landing/scenes.ts";
import { inAnyOrder } from "../models/landing/orders.ts";
import { held } from "../models/landing/check.ts";
import { differs, onTheHost, onTheModel, whileThingsGoWrong } from "../models/landing/scenes.ts";

for (const scene of scenes) test(scene.name, async t => {
  assert.deepEqual(differs(scene, await onTheModel(scene)), [], "the model");
  const seen = await onTheHost(scene);
  assert.deepEqual(scene.happens.map(([what], at) => [what, ...seen.then[at]!]), scene.happens, "the host, line by line");
  assert.deepEqual([...differs(scene, seen), ...seen.late], [], "the host, once nothing moves any more");
  const { tried, failed } = await whileThingsGoWrong(scene);
  assert.deepEqual(failed, [], "the host, while things go wrong");
  t.diagnostic(`the same after each of ${tried} failures and restarts`);
});

for (const scene of withoutAQueue) test(scene.name, async t => {
  const seen = await onTheHost(scene, undefined, false);
  assert.deepEqual(scene.happens.map(([what], at) => [what, ...seen.then[at]!]), scene.happens, "the host, line by line");
  assert.deepEqual([...differs(scene, seen, false), ...seen.late], [], "the host, once nothing moves any more");
  const { tried, failed } = await whileThingsGoWrong(scene, false);
  assert.deepEqual(failed, [], "the host, while things go wrong");
  t.diagnostic(`the same after each of ${tried} failures and restarts`);
});

test("the rules hold in 3,000 random orders of pushes, checks, failures and restarts", async () => assert.deepEqual(await inAnyOrder(3000), []));
test("… and in 3,000 more with pushes around the host, nothing gets onto main unchecked", async () => assert.deepEqual(await inAnyOrder(3000, { aroundTheHost: true }), []));
test("… and in 3,000 more without a queue: what fails is on main, and never ships", async () => assert.deepEqual(await inAnyOrder(3000, { queue: false }), []));
test("the rules agree with each other: a model keeps them all in every state two changes can reach", async () => assert.deepEqual(await held(), []));
