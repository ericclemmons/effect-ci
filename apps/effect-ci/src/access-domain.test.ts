// Who gets in, and which check gets which secret, as ../domain/access says it. People own that folder: when this fails, the code is wrong, not the scene.
import assert from "node:assert/strict";
import test from "node:test";
import { arrives, checks, given, goesTo, inOneCheck, may, opens, ruleOnCloudflare, signIn, type Tries } from "../domain/access/scenes.ts";
import { arrivesAs, finds, inOneCheckFinds, sshOpens } from "../models/access/checks.ts";
import { commandsGoTo } from "../models/access/projects.ts";
import { becomesOf, letsIn } from "../models/access/sign-in.ts";
import { whoMay } from "../models/access/visitors.ts";

for (const [name, scene] of Object.entries(signIn)) test(name, async t => {
  assert.deepEqual(await letsIn(t, scene), typeof scene.after === "string" ? scene.after : [...scene.after].sort());
});

for (const [becomes, rules] of Object.entries(ruleOnCloudflare)) for (const rule of rules) test(`A rule on Cloudflare, ${rule}: ${becomes}`, async t => {
  assert.equal(await becomesOf(t, rule), becomes);
});

for (const [tries, who] of Object.entries(may)) test(`Who may ${tries}`, async () => {
  assert.deepEqual(await whoMay(tries as Tries), who);
});

for (const [what, rows] of Object.entries(given)) test(`A check that asks for ${what}`, async () => {
  for (const [index, on] of checks.entries()) assert.equal(await finds(what, on), rows[index], on);
});
test("A secret inside one check", async () => assert.deepEqual(await inOneCheckFinds(), inOneCheck));
for (const [who, rows] of Object.entries(arrives)) test(`What arrives from ${who}`, async () => {
  for (const [how, what] of Object.entries(rows)) assert.equal(await arrivesAs(who, how), what, how);
});
for (const [what, answer] of Object.entries(opens)) test(`ci ssh opens ${what}: ${answer}`, async () => assert.equal(await sshOpens(what), answer));
for (const [project, where] of Object.entries(goesTo)) test(`Commands in ${project} go to ${where}`, () => assert.equal(commandsGoTo(project), where));
