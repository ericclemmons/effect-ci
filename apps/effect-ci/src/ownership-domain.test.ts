// Is this ours to change or delete? As ../domain/ownership says it. People own that folder: when this fails, the code is wrong, not the scene.
// Every scene is played by the real `ci setup` and `ci teardown`, on a Cloudflare account in memory (../models/ownership).
import assert from "node:assert/strict";
import test from "node:test";
import * as domain from "../domain/ownership/scenes.ts";
import { refuseOlder } from "../live-settings.ts";
import { imagesAfter, liveSites, onlyWhenAsked, playScene, settingsAfter } from "../models/ownership/scenes.ts";

for (const scene of [...domain.scenes, ...domain.bobHasOne, ...domain.bobHasReplacedOne, ...domain.cutOffAfter, ...domain.refused]) test(scene.name, async () =>
  assert.deepEqual(await playScene(scene), []));

test("the live sites of her host go only when it proves that they are its own, and only when she says so", async () => {
  const { said, host } = await liveSites("");
  assert.match(said.error ?? "", /Nothing was deleted\./);
  assert.deepEqual([said.changes, host], [[], true]);
  // What happens after she was asked is only so when she is.
  for (const [command, choice] of [["--apps", "--apps"], ["--keep-apps", "--keep-apps"], ["asked", "--apps"]] as const) {
    const { live, host, said } = await liveSites(command);
    assert.deepEqual(live, domain.sites.filter(site => command === "asked" || !onlyWhenAsked(site)).map(site => [site.name, site[choice]]), `${command}\n${said.error ?? said.said.join("\n")}`);
    assert.equal(host, false);
  }
});
for (const { name, updates } of domain.images) test(`images: ${name}`, async () =>
  assert.deepEqual(await imagesAfter(updates), updates.map(({ has }) => [...has].sort())));
for (const { name, setups } of domain.settings) test(`settings: ${name}`, async () =>
  assert.deepEqual(await settingsAfter(setups), setups.map(({ changes }) => changes)));

test("an older version of effect-ci never replaces a newer one, unless she says so", () => {
  const goes = (live: string, own: string, flag: Record<string, string>) => { try { refuseOlder(flag, "shop", live, own, "prebuilt"); return "goes ahead"; } catch { return "stops"; } };
  for (const { host, andLaterCommits, hers: own, setup: wanted } of domain.versions) {
    const live = host === "not recorded" ? "" : `${host}${andLaterCommits ? "+470d4fc7" : ""}`;
    assert.deepEqual([goes(live, own, {}), goes(live, own, { EFFECT_CI_ALLOW_OLDER: "1" })], [wanted, "goes ahead"], `${own} over ${live}`);
  }
});
