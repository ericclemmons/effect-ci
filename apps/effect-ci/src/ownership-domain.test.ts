// Is this ours to change or delete? As ../domain/ownership says it. People own that folder: when this fails, the code is wrong, not the scene.
// Every scene is played by the real `ci setup` and `ci teardown`, on a Cloudflare account in memory (../models/ownership).
import assert from "node:assert/strict";
import test from "node:test";
import * as domain from "../domain/ownership/scenes.ts";
import { refuseOlder } from "../live-settings.ts";
import { becomes, imagesAfter, liveSites, settingsAfter } from "../models/ownership/scenes.ts";

/** What becomes of both commands is what the domain says, and none of its rules is broken. */
const play = async (before: ReadonlyArray<string>, who: domain.Who, wanted: { readonly setup?: domain.Setup; readonly teardown?: domain.Teardown }) =>
  assert.deepEqual(await becomes(before, who, wanted), { found: wanted, broken: [] }, who);

for (const [name, { before, ...people }] of Object.entries(domain.scenes)) test(name, async () => {
  for (const [who, wanted] of Object.entries(people)) await play(before, who as domain.Who, wanted);
});
for (const thing of domain.onlyOne) test(`Bob has ${thing} by the name of her host: both stop, and name it`, () =>
  play([`Bob has ${thing}`], "Ada", { setup: "stops", teardown: "stops" }));
for (const thing of domain.onlyOne.filter(thing => thing !== "the images")) test(`Bob has replaced ${thing} of her host: both stop, and name it`, () =>
  play(["Ada sets the host up", `Bob replaces ${thing}`], "Ada", { setup: "stops", teardown: "stops" }));
for (const [thing, wanted] of Object.entries(domain.cutOffAfter)) test(`her first setup is cut off after Cloudflare made ${thing}`, () =>
  play([`cut off after ${thing}`], "Ada", wanted));
for (const thing of Object.keys(domain.cutOffAfter)) test(`Cloudflare refuses her first setup ${thing}: she can go on`, () =>
  play([`refused ${thing}`], "Ada", { setup: "goes ahead", teardown: "removes the host" }));

test("the live sites of her host go only when it proves that they are its own, and only when she says so", async () => {
  const { said, host } = await liveSites("");
  assert.match(said.error ?? "", /Nothing was deleted\./);
  assert.deepEqual([said.changes, host], [[], true]);
  // What happens after she was asked is only so when she is.
  for (const [command, choice] of [["--apps", "--apps"], ["--keep-apps", "--keep-apps"], ["asked", "--apps"]] as const) {
    const { live, host, said } = await liveSites(command);
    assert.deepEqual(live, Object.fromEntries((command === "asked" ? Object.keys(domain.sites) : Object.keys(domain.sites).filter(site => !/ asked/.test(site))).map(site => [site, domain.sites[site]![choice]])), `${command}\n${said.error ?? said.said.join("\n")}`);
    assert.equal(host, false);
  }
});
for (const [name, updates] of Object.entries(domain.images)) test(`images: ${name}`, async () =>
  assert.deepEqual(await imagesAfter(updates), updates.map(({ has }) => [...has].sort())));
for (const [name, typed] of Object.entries(domain.settings)) test(`settings: ${name}`, async () =>
  assert.deepEqual(await settingsAfter(typed), typed.map(({ changes }) => changes)));

test("an older version of effect-ci never replaces a newer one, unless she says so", () => {
  const version = (text: string) => text === "not recorded" ? "" : text.replace(" and later commits", "+470d4fc7");
  const goes = (live: string, own: string, flag: Record<string, string>) => { try { refuseOlder(flag, "shop", version(live), own, "prebuilt"); return "goes ahead"; } catch { return "stops"; } };
  for (const [live, own, wanted] of domain.versions)
    assert.deepEqual([goes(live, own, {}), goes(live, own, { EFFECT_CI_ALLOW_OLDER: "1" })], [wanted, "goes ahead"], `${own} over ${live}`);
});
