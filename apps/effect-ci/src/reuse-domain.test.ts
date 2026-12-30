// Whether an earlier pass still counts, as ../domain/reuse says it. People own that folder: when this fails, the code is wrong, not the scene.
// Every scene is played on the host's real runs, records and answers (../models/reuse/world.ts plays the outside).
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { atWork, stories, storiesWithoutAQueue, whatChanged, whatItIs, whoseWord, withoutAQueue } from "../domain/reuse/scenes.ts";
import { believed, everywhere, onMainAlone, meanwhile, played } from "../models/reuse/scenes.ts";

// The host's log would bury what differs.
for (const level of ["log", "info", "warn", "error"] as const) mock.method(console, level, () => {});

const each = <A>(what: string, scenes: Readonly<Record<string, A>>, play: (name: string, scene: A, early: boolean) => Promise<unknown>) => {
  for (const [name, scene] of Object.entries(scenes)) test(`${what}${name}`, { timeout: 20_000 }, async () => {
    assert.deepEqual(await play(name, scene, true), scene);
    // The host looks for a pass as soon as it gets a push, and once more in the run. Without the first look, the second comes out the same.
    assert.deepEqual(await play(name, scene, false), JSON.parse(JSON.stringify(scene).replaceAll("reused, in a run", "reused")), "when no push is answered before its run");
  });
};
each("Another commit, and what is different is ", whatChanged, (row, _, early) => everywhere(row, early));
each("Another commit with the same files, and of the check: ", whatItIs, (row, _, early) => everywhere(row, early, ["as it is"]));
each("Without a queue, a commit with the same files, and of the check: ", withoutAQueue, (row, _, early) => onMainAlone(row, early));
const inOrder = <A extends { readonly name: string; readonly happens: unknown }>(what: string, scenes: ReadonlyArray<A>, play: (scene: A, early: boolean) => Promise<unknown>) =>
  each(what, Object.fromEntries(scenes.map(({ name, happens }) => [name, happens])), (name, _, early) => play(scenes.find(scene => scene.name === name)!, early));
inOrder("", stories, played);
inOrder("", storiesWithoutAQueue, (scene, early) => played(scene, early, false));
inOrder("At work: ", atWork, meanwhile);
for (const [writer, readers] of Object.entries(whoseWord)) test(`That a step passed, in the word of ${writer}`, async () => assert.deepEqual(await believed(writer), readers));
