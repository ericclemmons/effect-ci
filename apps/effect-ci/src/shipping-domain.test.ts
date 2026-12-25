// What is live, and which commit may replace it, as ../domain/shipping says it. People own that folder: when this fails, the code is wrong, not the scene.
// Each scene is played on the host's real runs, in memory (../models/shipping/world.ts plays the outside).
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { goingBack, whatRunsAgain, whenAdaIsStillDeploying, whenBobIsFirst, whoDeploys } from "../domain/shipping/scenes.ts";
import { adaIsStillDeploying, bobIsFirst, deploys, goesBack, runsAgain } from "../models/shipping/scenes.ts";

// The host's log would bury what differs.
for (const level of ["log", "info", "warn", "error"] as const) mock.method(console, level, () => {});

const play = <What extends string, End>(title: string, scenes: Readonly<Record<What, End>>, plays: (what: What) => Promise<unknown>) => {
  for (const [what, end] of Object.entries(scenes) as Array<[What, End]>) test(`${title}: ${what}`, async () => assert.deepEqual(await plays(what), end));
};
play("Ada's deploy is at work when Bob's is ready", whenAdaIsStillDeploying, adaIsStillDeploying);
play("Bob's run is first, though Ada's commit landed before his", whenBobIsFirst, bobIsFirst);
play("v1, Bob's v2, and back to v1", Object.fromEntries(goingBack.map(bobs => [bobs, "v1"])) as Record<(typeof goingBack)[number], string>, goesBack);
play("since everything is live, this is new", whatRunsAgain, runsAgain);
play("who deploys", whoDeploys, deploys);

test("main's log says why a deploy waits, when that isn't plain", async () => {
  for (const [what, line] of [["nobody can tell whether her run goes on", /can't tell whether run \S+ still goes, so waiting for it/],
    ["somebody stopped her run, but her deploy may still be at work", /was stopped, but its command may still run: waiting until its Container is gone/]] as const) {
    const log: string[] = [];
    await adaIsStillDeploying(what, log);
    assert.match(log.join("\n"), line);
  }
});
