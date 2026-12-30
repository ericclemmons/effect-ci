// What `ci setup` and `ci teardown` say when they stop, or leave something: what is wrong, that nothing was changed, and what to type instead.
// Whether they stop is in ../domain/ownership.
import assert from "node:assert/strict";
import test from "node:test";
import { CloudflareDoesNotSay, DeleteByHand, LoginMayNot, LoseFromRecord, MakeOneByHand, SetUp, SignInToAnotherAccount, TearDown } from "../domain/ownership/ownership.ts";
import { liveSites, says } from "../models/ownership/scenes.ts";

const S = new SetUp({ by: "Ada" }), H = "effect-ci-shop", other = "Ada in another project called shop", clone = "Ada in a clone from a host in another account", bob = "Bob in a clone of shop";
const theirs = `  Worker ${H}\n  R2 bucket ${H}-cache\n  Access service token ${H}-agents\n  Access application ${H}\n  Access application for ${H}'s /git\n  Workflow ${H}\n  Workflow ${H}-push\n`;
const texts: ReadonlyArray<readonly [name: string, before: Parameters<typeof says>[0], who: Parameters<typeof says>[1], commands: ReadonlyArray<string>, text: RegExp]> = [
  ["a lost record, setup", [S, new LoseFromRecord({ what: "everything" })], "Ada", ["ci setup"],
    new RegExp(`: setup would take them over\\. Nothing was changed\\.\\n${theirs}${H} is an Effect CI host already\\.`)],
  ["a lost record, teardown", [S, new LoseFromRecord({ what: "everything" })], "Ada", ["ci teardown", "ci teardown --yes"],
    new RegExp(`^There is no state for host ${H} \\(on this computer\\), so nothing shows whose these are in Cloudflare account 0+\\. Nothing was deleted\\.\\n${theirs}[^]*delete by hand what you know is the host's\\.$`)],
  ["somebody has the name, setup", [new MakeOneByHand({ what: "the Worker" })], "Ada", ["ci setup"],
    new RegExp(`Nothing was changed\\.\\n  Worker ${H}\\nGive the host another name:\\n  ci setup --name <host>\\n`)],
  ["somebody has the name, teardown", [S, new DeleteByHand({ what: "the bucket" }), new MakeOneByHand({ what: "the bucket", withFiles: true })], "Ada", ["ci teardown"],
    new RegExp(`^The state of host ${H} \\(on this computer\\) doesn't show that these are the host's, [^]*Nothing was deleted\\.\\n  R2 bucket ${H}-cache\\n`)],
  ["a colleague's host", [S], bob, ["ci setup"], new RegExp(`\\n  ci login https://${H}\\.t\\.workers\\.dev\\n  ci push\\n[^]*\\n  ci setup --name <host>\\n`)],
  ["another account", [S, new SignInToAnotherAccount()], "Ada", ["ci setup", "ci teardown --yes"],
    new RegExp(`^Host ${H} was set up in Cloudflare account First \\(0+\\), and you are signed in to Second \\(2+\\)\\. Nothing was (changed|deleted)\\.\\n.*\\n  CLOUDFLARE_ACCOUNT_ID=0+ ci (setup|teardown) --name ${H}`)],
  ["no account in the record", [S, new LoseFromRecord({ what: "in which account the host is" })], "Ada", ["ci teardown --yes"],
    /doesn't say which Cloudflare account it is in\. Nothing was deleted\./],
  ["a clone from elsewhere", [S], clone, ["ci setup", "ci setup --plan", "ci setup --budget 25", "ci teardown --yes"],
    new RegExp(`^This project is on https://${H}\\.elsewhere\\.workers\\.dev, which isn't in Cloudflare account 0+, where you are signed in\\. Nothing was (?![^]*ci teardown --name)`)],
  ["another project's", [S], other, ["ci setup", "ci teardown --yes"],
    new RegExp(`^Host ${H} is already set up by github\\.com/ada/shop, [^]*\\n  ci (setup|teardown) --name ${H}`)],
  ["another project's, half made", [new SetUp({ by: "Ada", refused: "both workflows" })], other, ["ci setup"],
    new RegExp(`(^|\\n)Host ${H} was partly set up by github\\.com/ada/shop, by a setup that stopped`)],
  ["set up by another project", [S, new SetUp({ by: other, name: true })], other, ["ci teardown --yes"],
    new RegExp(`^Host ${H} was set up by github\\.com/ada/shop, not by this project\\. Nothing was deleted\\.[^]*ci teardown --name ${H}$`)],
  ["nobody knows by which project", [S, new LoseFromRecord({ what: "for which project the host is" })], "Ada", ["ci teardown --yes"],
    new RegExp(`^Nothing says which project set host ${H} up\\. Nothing was deleted\\.[^]*ci teardown --name ${H}$`)],
  ["a shared host, its owner", [S, new SetUp({ by: "Ada in blog", name: true })], "Ada", ["ci teardown --yes"],
    new RegExp(`^Host ${H} has other projects on it\\. Nothing was deleted\\.\\nOn it, and without a host once it is gone:\\n  blog\\n  shop\\n[^]*ci teardown --name ${H}$`)],
  ["a shared host, its guest", [S, new SetUp({ by: "Ada in blog", name: true })], "Ada in blog", ["ci teardown --yes"],
    new RegExp(`^This project is on host ${H}, which isn't named after it\\. Nothing was deleted\\.\\nOn it, [^]*\\n  blog\\n  shop\\n`)],
  ["a half gone host", [S, new TearDown({ by: "Ada", cutOffAfter: "the Worker" })], "Ada", ["ci setup"],
    new RegExp(`Nothing was changed\\. Finish it first:\\n  ci teardown --name ${H} --yes$`)],
  ["a host without its Worker", [S, new DeleteByHand({ what: "the Worker" })], "Ada", ["ci setup"],
    new RegExp(`^Host ${H}'s Worker is gone, and its settings with it\\. Nothing was changed\\.\\nWhat remains:\\n  workflow ${H}\\n  Access application ${H}-bypass\\n  Access application ${H}\\n[^]*ci teardown --name ${H} --yes\\n  ci setup --name ${H}\\n`)],
  ["a newer host", [S, new SetUp({ by: "Ada", version: "a newer one" })], "Ada", ["ci setup"],
    new RegExp(`^Host ${H} runs version 100\\.0\\.0, and this CLI is the older 99\\.0\\.0\\. Nothing was changed\\.\\nRun this instead, with the same flags:\\n  npm i -g effect-ci && ci setup --name ${H}\\nTo roll back on purpose, add --allow-older\\.`)],
  ["a login without rights", [S, new LoginMayNot({ what: "manage API tokens" })], "Ada", ["ci setup"],
    /would delete the host's Containers token, which builds CI\.images\. Nothing was changed\./],
  ["no answer", [S, new CloudflareDoesNotSay({ what: "anything" })], "Ada", ["ci setup"], new RegExp(`^Could not read ${H}'s current settings, so nothing was changed`)],
];
for (const [name, before, who, commands, text] of texts) test(`it says what is wrong: ${name}`, async () => {
  for (const command of commands) {
    const said = await says(before, who, command);
    assert.match(said.text, text, command);
    assert.deepEqual([said.stops, said.changes], [true, []], command);
  }
});

test("teardown never makes a State Store in an account without one", async () => {
  const said = await says([], "Ada", "EFFECT_CI_STATE_STORE=cloudflare ci teardown --yes");
  assert.match(said.text, /account First \(0+\) has no State Store, so it has no record of host effect-ci-shop\. Nothing was deleted\./);
  assert.deepEqual([said.stops, said.changes], [true, []]);
});

test("a shared host: setup says that it changes it for all, and teardown who loses it", async () => {
  const shared = [S, new SetUp({ by: "Ada in blog", name: true })];
  assert.match((await says(shared, "Ada", "ci setup --plan")).text, new RegExp(`^Host ${H} is shared: what setup changes, it changes for every project on it \\(blog, shop\\)\\.`));
  assert.match((await says([S], "Ada in blog", `ci setup --name ${H}`)).text, new RegExp(`^Host ${H} is shared, and was set up by github\\.com/ada/shop: what setup changes, it changes for every project on it\\.`));
  assert.doesNotMatch((await says([S], "Ada", "ci setup --plan")).text, /is shared/);
  assert.match((await says(shared, "Ada", `ci teardown --name ${H}`)).text, new RegExp(`^These projects lose their host:\\n  blog\\n  shop\\nHost ${H} would remove:`));
  assert.match((await says(shared, "Ada", `ci teardown --yes --name ${H}`)).text, new RegExp(`These projects lose host ${H}: blog, shop`));
});

test("a teardown that couldn't finish says what is left, what that can still do, and how to go on", async () => {
  const held = await says([S], "Ada", "ci teardown --yes", { fail: `DELETE /r2/buckets/${H}-cache` });
  assert.match(held.text, new RegExp(`Host ${H} is not all gone\\. Still in the account:\\n(?:  .*\\n)*  R2 bucket ${H}-cache: what is stored in it costs money\\n[^]*It stopped: R2 didn't delete the bucket ${H}-cache: an upload that never finished holds it, `
    + `and R2 drops that within two days\\. Run teardown again then, [^]*Go on with it:\\n  ci teardown --name ${H} --yes`));
  const token = await says([new SetUp({ by: "Ada", cutOffAfter: "the API token" })], "Ada", "ci teardown --yes");
  assert.match(token.text, new RegExp(`  API token effect-ci ${H} containers \\(.*\\): still starts Containers in this account`));
  assert.doesNotMatch(token.text, /Go on with it/, "the next one can't tell either whose it is");
  assert.deepEqual([held.code, token.code], [1, 1]);
});

test("live sites: teardown names them and what goes with them, asks what becomes of them, and says why one stays", async () => {
  assert.match((await liveSites("")).said.error!, /^Nothing was deleted\. Host effect-ci-shop deployed these live sites:\n {2}shop \(its 1 Durable Object class and all their data go with it\)\n {2}used\n[^]*--yes --apps .*\n.*--yes --keep-apps/);
  const { said } = await liveSites("asked"), text = said.said.join("\n");
  assert.match(text, /\nLeft live:\n {2}used: Cloudflare refused: another Worker still binds to it\n {2}news: deployed by someone else after the host's last deploy\n {2}late: not shown when you were asked\n/);
  assert.match(text, /\n {2}blog: deployed by someone else after the host's last deploy/);
  assert.doesNotMatch(said.changes.join(), /force/);
});
