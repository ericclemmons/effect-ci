// Who must say yes, and to exactly what, as ../domain/approvals says it. People own that folder: when this fails, the code is wrong, not the scene.
// Played on the host's real run and the real CLI (../models/approvals).
import assert from "node:assert/strict";
import test, { describe } from "node:test";
import { traceBinary } from "@effect-ci/ci/trace";
import { asksAgain, goesOnUnasked, scenes } from "../domain/approvals/scenes.ts";
import { askedAgain, played } from "../models/approvals/scenes.ts";

for (const [name, scene] of Object.entries(scenes)) test(name, async () => {
  const { asked, online, ends } = scene;
  assert.deepEqual(await played(scene), { asked, online, ends });
});

for (const [what, rows] of Object.entries({ "goes on unasked": goesOnUnasked, "asks again": asksAgain }))
  describe(`after a yes it ${what}`, { concurrency: 5, skip: !traceBinary() && "no tracer here" }, () => {
    for (const [name, row] of Object.entries(rows)) test(name, async () => {
      const found = await askedAgain(row);
      assert.deepEqual(found, Object.fromEntries(Object.keys(found).map(where => [where, what])));
    });
  });
