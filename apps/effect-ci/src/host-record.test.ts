// A host's record is under its name alone. Teardown and setup act on it only in the account it is about, and teardown
// only on a host the record can delete.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

const run = (input: object) => {
  const { PATH, HOME, SETUP_CODE } = process.env;
  const done = spawnSync(process.execPath, [fileURLToPath(new URL("./host-record.fixture.ts", import.meta.url)), JSON.stringify(input)], { env: { PATH, HOME, ...(SETUP_CODE ? { SETUP_CODE } : {}) }, encoding: "utf8", timeout: 180_000 });
  assert.equal(done.status, 0, done.stderr);
  return JSON.parse(done.stdout.trim().split("\n").at(-1)!) as { done?: { removed: boolean; plan: { action: string; resource: string }[] }; error?: string; changes: string[]; envFile: boolean };
};
const untouched = (result: ReturnType<typeof run>, message: RegExp) => {
  assert.match(result.error ?? JSON.stringify(result), message);
  assert.deepEqual([result.changes, result.envFile], [[], true]);
};

test("teardown without the host's state deletes nothing, listing or not, and names what is there", () => {
  for (const confirm of [true, false])
    untouched(run({ op: "teardown", signedIn: 1, worker: 1, images: 1, confirm }), /^There is no state for host effect-ci \(on this computer\), so nothing shows whose these are in Cloudflare account 1+\. Nothing was deleted\.\n {2}Worker effect-ci\n {2}Access application effect-ci\n[^]*delete by hand what you know is the host's\.$/);
});

test("signed in to another account, teardown and setup name both accounts and change nothing", () => {
  const both = /^Host effect-ci was set up in Cloudflare account First \(1+\), and you are signed in to Second \(2+\)\. Nothing was (deleted|changed)\./;
  untouched(run({ op: "teardown", signedIn: 2, worker: 1, images: 2, record: "whole" }), both);
  untouched(run({ op: "setup", signedIn: 2, worker: 1, record: "whole" }), both);
});

test("a record that doesn't say its account is not acted on", () => {
  untouched(run({ op: "teardown", signedIn: 1, worker: 1, images: 1, record: "without account" }), /doesn't say which Cloudflare account it is in\. Nothing was deleted\./);
});

test("teardown with the State Store never makes one in an account without it", () => {
  untouched(run({ op: "teardown", signedIn: 2, worker: 1, store: true }), /account Second \(2+\) has no State Store, so it has no record of host effect-ci\. Nothing was deleted\./);
});

test("teardown in the host's account removes it", () => {
  const { done, error, changes, envFile } = run({ op: "teardown", signedIn: 1, worker: 1, images: 1, record: "whole" });
  assert.equal(error, undefined);
  assert.deepEqual([done!.removed, envFile], [true, false]);
  for (const change of [/^DELETE one\/workers\/scripts\/effect-ci/, /^DELETE one\/access\/apps\//, /^DELETE \/v2\/one\/effect-ci-ci-images\/manifests\//]) assert.ok(changes.some(line => change.test(line)), `${change} in ${changes}`);
  assert.ok(changes.every(line => !line.includes("two")));
});

test("a name with nothing to it removes nothing, and says so; images by that name are listed and stay", () => {
  const nothing = run({ op: "teardown", signedIn: 1 });
  assert.deepEqual([nothing.error, nothing.done!.removed, nothing.done!.plan, nothing.changes], [undefined, false, [], []]);
  const images = run({ op: "teardown", signedIn: 1, images: 1 });
  assert.match(images.error!, /Container images effect-ci-ci-images/);
  assert.deepEqual(images.changes, []);
});
