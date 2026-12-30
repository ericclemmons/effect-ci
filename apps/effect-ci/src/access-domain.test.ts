// Who gets in, and which check gets which secret, as ../domain/access says it. People own that folder: when this fails, the code is wrong, not the scene.
import assert from "node:assert/strict";
import test from "node:test";
import { arrives, columns, given, goesTo, inOneCheck, may, opens, ruleOnCloudflare, signIn, type Tries } from "../domain/access/scenes.ts";
import { arrivesAs, everyCheck, finds, inOneCheckFinds, sshOpens } from "../models/access/checks.ts";
import { commandsGoTo } from "../models/access/projects.ts";
import { becomesOf, letsIn } from "../models/access/sign-in.ts";
import { whoMay } from "../models/access/visitors.ts";

for (const scene of signIn) test(scene.name, async t => {
  assert.deepEqual(await letsIn(t, scene), typeof scene.after === "string" ? scene.after : [...scene.after].sort());
});

for (const { rule, ...becomes } of ruleOnCloudflare) test(`A rule on Cloudflare, ${rule}`, async t => {
  assert.deepEqual(await becomesOf(t, rule), becomes);
});

for (const [tries, who] of Object.entries(may)) test(`Who may ${tries}`, async () => {
  assert.deepEqual(await whoMay(tries as Tries), who);
});

const answers: ReadonlyArray<string> = Object.values(columns).flat();
/** A row without its answers names it. */
const said = (row: object) => Object.entries(row).filter(([key]) => !answers.includes(key)).map(([key, value]) => `${key}: ${String(value)}`).join(", ");
for (const row of given) test(`What a check finds, ${said(row)}`, async () => {
  for (const on of everyCheck) assert.equal(await finds(row, on), row[on], on);
});
test("A secret inside one check", async () => assert.deepEqual(await inOneCheckFinds(), inOneCheck));
for (const row of arrives) test(`What arrives, ${said(row)}`, async () => assert.equal(await arrivesAs(row), row.arrives));
for (const row of opens) test(`Whether ci ssh opens a check, ${said(row)}`, async () => assert.equal(await sshOpens(row), row.ciSshOpensIt));
for (const row of goesTo) test(`Where commands go, ${said(row)}`, () => assert.equal(commandsGoTo(row), row.commandsGoTo));
