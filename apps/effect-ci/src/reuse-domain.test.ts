// Whether an earlier pass still counts, as ../domain/reuse says it. People own that folder: when this fails, the code is wrong, not the scene.
// Every scene is played on the host's real runs, records and answers (../models/reuse/world.ts plays the outside).
import assert from "node:assert/strict";
import test from "node:test";
import { atWork, stories, whatChanged, whatItIs, whoseWord } from "../domain/reuse/scenes.ts";
import { believed, everywhere, meanwhile, played } from "../models/reuse/scenes.ts";

const each = <A>(what: string, scenes: Readonly<Record<string, A>>, play: (name: string, scene: A, early: boolean) => Promise<unknown>) => {
  for (const [name, scene] of Object.entries(scenes)) test(`${what}${name}`, { timeout: 20_000 }, async () => {
    assert.deepEqual(await play(name, scene, true), scene);
    // The host looks for a pass as soon as it gets a push, and once more in the run. Without the first look, the second comes out the same.
    assert.deepEqual(await play(name, scene, false), JSON.parse(JSON.stringify(scene).replaceAll("reused, in a run", "reused")), "when no push is answered before its run");
  });
};
each("Another commit, and what is different is ", whatChanged, (row, _, early) => everywhere(row, early));
each("Another commit with the same files, and of the check: ", whatItIs, (row, _, early) => everywhere(row, early, ["as it is"]));
each("", stories, (_, story, early) => played(story, early));
each("At work: ", atWork, (what, _, early) => meanwhile(what, early));
for (const [writer, readers] of Object.entries(whoseWord)) test(`That a step passed, in the word of ${writer}`, async () => assert.deepEqual(await believed(writer), readers));
