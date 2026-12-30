// Whether an earlier pass still counts, as ../domain/reuse says it. People own that folder: when this fails, the code is wrong, not the scene.
// Every scene is played on the host's real runs, records and answers (../models/reuse/world.ts plays the outside).
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { atWork, places, stories, storiesWithoutAQueue, whatChanged, whatItIs, whoseWord, withoutAQueue } from "../domain/reuse/scenes.ts";
import * as host from "../models/reuse/host.ts";
import * as model from "../models/reuse/model.ts";
import { asTheModelDoes, inShort, playScene } from "../models/reuse/play.ts";
import { believes, playChanged, playCheck } from "../models/reuse/tables.ts";

// The host's log would bury what differs.
for (const level of ["log", "info", "warn", "error"] as const) mock.method(console, level, () => {});

// The host looks for a pass as soon as it gets a push, and once more in the run. Without the first look, the second comes out the same.
const both = [{ early: true, name: "the host" }, { early: false, name: "the host, when no push is answered before its run" }] as const;

const isPlace = (name: string): name is host.Place => name in places;
const row = (name: string, thens: object, play: (places: ReadonlyArray<host.Place>, how: host.How) => Promise<object>) => test(name, async () => {
  const where = Object.keys(thens).filter(isPlace), expected = Object.fromEntries(Object.entries(thens).filter(([name]) => isPlace(name)));
  assert.deepEqual(await play(where, { early: true }), expected, both[0].name);
  assert.deepEqual(await play(where, { early: false }), Object.fromEntries(Object.entries(expected).map(([place, then]) => [place, then === "reused, in a run" ? "reused" : then])), both[1].name);
});
const named = (check: object) => Object.entries(check).map(([name, is]) => `${name} ${is}`).join(", ") || "nothing";
for (const { different, ...thens } of whatChanged) void row(`Another commit, and what is different is ${different}`, thens, (where, how) => playChanged(different, where, how));
for (const { check, ...thens } of whatItIs) void row(`Another commit with the same files, and of the check: ${named(check)}`, thens, (where, how) => playCheck(check, where, how));
for (const { check, ...thens } of withoutAQueue) void row(`Without a queue, a commit with the same files, and of the check: ${named(check)}`, thens, (where, how) => playCheck(check, where, { ...how, queue: false }));
for (const { saidBy, takenBy } of whoseWord) test(`That a step passed, in the word of a run: ${named(saidBy)}`, async () => assert.deepEqual(await believes(saidBy), takenBy));

for (const [scenes, queue] of [[stories, true], [storiesWithoutAQueue, false]] as const) for (const scene of scenes) test(scene.name, async () => {
  assert.deepEqual(await playScene(scene, model.passes({ queue }), inShort), [], "the model");
  const images = scene.steps.some((step) => step._tag === "When" && "image" in step.command);
  await Promise.all(both.map(async ({ early, name }) => assert.deepEqual(await playScene(scene, host.passes({ early, queue, images }), early ? undefined : inShort), [], name)));
});
for (const scene of atWork) test(`At work: ${scene.name}`, { timeout: 20_000 }, async () => {
  const { firstTime } = scene;
  assert.deepEqual(await playScene(scene, model.atWork({ firstTime })), [], "the model");
  for (const { early, name } of both) assert.deepEqual(await playScene(scene, host.atWork({ early, firstTime })), [], name);
});
test("the host does what the model does, in random orders of pushes, landings and runs by hand", async (t) => {
  for (const queue of [true, false]) assert.deepEqual(await asTheModelDoes((how) => host.passes({ early: true, images: true, ...how }), { runs: 40, queue }), undefined, queue ? "with a queue" : "without a queue");
  t.diagnostic("40 with a queue, 40 without");
});
