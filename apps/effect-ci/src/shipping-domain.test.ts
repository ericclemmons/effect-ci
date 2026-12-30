// What is live, and which commit may replace it, as ../domain/shipping says it. People own that folder: when this fails, the code is wrong, not the scene.
// Each scene is played by the model and on the host's real runs, in memory (../models/shipping/world.ts plays the outside).
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { scenes, whatRunsAgain, whoDeploys } from "../domain/shipping/scenes.ts";
import { asTheModelDoes } from "../models/shipping/compare.ts";
import { deploys, host, runsAgain, waysToSay } from "../models/shipping/host.ts";
import { everyState, model, playScene } from "../models/shipping/model.ts";

// The host's log would bury what differs.
for (const level of ["log", "info", "warn", "error"] as const) mock.method(console, level, () => {});

for (const scene of scenes) test(scene.name, async () => {
  assert.deepEqual(await playScene(scene, model()), [], "the model");
  for (const says of waysToSay(scene)) assert.deepEqual(await playScene(scene, host(says)), [], `the host, ${JSON.stringify(says)}`);
});
const row = (cells: object) => Object.entries(cells).map(([name, cell]) => `${name}: ${String(cell)}`).join(", ");
for (const { runs, ...what } of whatRunsAgain) test(`what runs again, ${row(what)}`, async () => assert.deepEqual(await runsAgain({ ...what, runs }), runs));
for (const { then, ...who } of whoDeploys) test(`who deploys, ${row(who)}`, async () => assert.equal(await deploys({ ...who, then }), then));

test("the rules agree with each other: the model keeps them all in every state two commits can reach, and three in four steps", (t) => {
  const { ways, wrong, never } = everyState();
  assert.deepEqual(wrong, []);
  assert.deepEqual(never, [], "it never happens");
  t.diagnostic(`${ways.length} states`);
});

test("the host does what the model does, in ten more stories that nobody wrote down", async () => assert.deepEqual((await asTheModelDoes((played) => played < 10)).wrong, []));

test("main's log says why a deploy waits, when that isn't plain", async () => {
  for (const [what, line] of [["… also while nobody can tell whether the first run goes on", /can't tell whether run \S+ still goes, so waiting for it/],
    ["… but while that may still be at work, it waits", /was stopped, but its command may still run: waiting until its Container is gone/]] as const) {
    const scene = scenes.find(({ name }) => name === what)!, played = host(waysToSay(scene)[0]);
    await playScene(scene, played);
    assert.match(await played.log(), line);
  }
});
