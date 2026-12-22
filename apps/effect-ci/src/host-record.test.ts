// A host's record is under its name alone. Teardown and setup act on it only in the account it is about, and teardown
// only on a host the record can delete.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

const run = (input: object) => {
  const { PATH, HOME } = process.env;
  const done = spawnSync(process.execPath, [fileURLToPath(new URL("./host-record.fixture.ts", import.meta.url)), JSON.stringify(input)], { env: { PATH, HOME }, encoding: "utf8", timeout: 180_000 });
  assert.equal(done.status, 0, done.stderr);
  return JSON.parse(done.stdout.trim().split("\n").at(-1)!) as { done?: { recorded: boolean; removed: boolean; plan: { action: string; resource: string }[] }; error?: string; changes: string[]; envFile: boolean };
};
const untouched = (result: ReturnType<typeof run>, message: RegExp) => {
  assert.match(result.error ?? JSON.stringify(result), message);
  assert.deepEqual([result.changes, result.envFile], [[], true]);
};

test("teardown on a computer without the host's record deletes nothing, listing or not", () => {
  for (const confirm of [true, false])
    untouched(run({ op: "teardown", signedIn: 1, worker: 1, images: 1, confirm }), /^Worker effect-ci is in Cloudflare account 1+, but this computer has no record of setting it up\. Nothing was deleted\.\n[^]*ci setup --adopt\n {2}ci teardown$/);
  untouched(run({ op: "teardown", signedIn: 1, worker: 1, images: 1, record: "without Worker" }), /has no record of setting it up/);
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
  assert.deepEqual([done!.recorded, done!.removed, envFile], [true, true, false]);
  for (const change of [/^DELETE one\/workers\/scripts\/effect-ci/, /^DELETE one\/access\/apps\//, /^DELETE \/v2\/one\/effect-ci-ci-images\/manifests\//]) assert.ok(changes.some(line => change.test(line)), `${change} in ${changes}`);
  assert.ok(changes.every(line => !line.includes("two")));
});

test("a name with nothing to it removes nothing; images left of a host that is gone still go", () => {
  const nothing = run({ op: "teardown", signedIn: 1 });
  assert.deepEqual([nothing.error, nothing.done!.removed, nothing.done!.plan, nothing.changes], [undefined, false, [], []]);
  const left = run({ op: "teardown", signedIn: 1, images: 1 });
  assert.deepEqual([left.done!.recorded, left.done!.removed, left.done!.plan], [false, true, [{ action: "delete", resource: "image effect-ci-ci-images" }]]);
});
