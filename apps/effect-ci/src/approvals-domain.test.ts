// Who must say yes, and to exactly what, as ../domain/approvals says it. People own that folder: when this fails, the code is wrong, not the scene.
// Played on the host's real run and the real CLI (../models/approvals).
import assert from "node:assert/strict";
import test, { describe } from "node:test";
import { traceBinary } from "@effect-ci/ci/trace";
import { LandCommit } from "../domain/approvals/approvals.ts";
import { asksAgain, goesOnUnasked, scenes, type Again } from "../domain/approvals/scenes.ts";
import { askedAgain, type Then } from "../models/approvals/again.ts";
import { asTheModelDoes, everyWay, model, playScene, today } from "../models/approvals/play.ts";

for (const scene of scenes) test(scene.name, async () => {
  assert.deepEqual(await playScene(scene, model), [], "the model");
  assert.deepEqual(await playScene(scene, today), [], "the host");
});

// Beside each other: most of the time they wait for a laptop's processes.
describe("in every case", { concurrency: 5 }, () => {
  const [first, second] = [{ step: "deploy", question: "Ship it?" }, { step: "deploy", question: "Tell the customers?" }];
  for (const [name, push] of Object.entries({
    "one question": new LandCommit({ asks: [first] }),
    "one question, and a preview": new LandCommit({ asks: [first], preview: true }),
    "two questions": new LandCommit({ asks: [first, second] }),
  })) test(`the host does what the model does, and keeps the rules, whatever happens: ${name}`, async (t) => {
    const { states, steps, ways } = everyWay(push);
    for (const way of ways) assert.deepEqual(await asTheModelDoes(way, today), undefined);
    t.diagnostic(`${steps} steps from ${states} states, in ${ways.length} pushes`);
  });

  for (const [then, rows] of [["goes on unasked", goesOnUnasked], ["asks again", asksAgain]] satisfies ReadonlyArray<[Then, Readonly<Record<string, Again>>]>)
    for (const [name, row] of Object.entries(rows)) test(`after a yes it ${then}: ${name}`, { skip: !traceBinary() && "no tracer here" }, async () => {
      const found = await askedAgain(row);
      assert.deepEqual(found, Object.fromEntries(Object.keys(found).map(where => [where, then])));
    });
});
