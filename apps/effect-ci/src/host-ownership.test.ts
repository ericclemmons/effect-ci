// Setup and teardown touch only what the deployment state holds. What else has a name the host uses is someone's own.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

interface Said { done?: any; error?: string; said: string[]; changes: string[]; has: string[] }
/** A fake account and a computer, for a series of commands. `forget`: another computer, without the record. */
const account = (t: TestContext) => {
  const directory = mkdtempSync(join(tmpdir(), "effect-ci-account-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const run = (op: string, options: object = {}): Said => {
    const { PATH } = process.env;
    const done = spawnSync(process.execPath, [fileURLToPath(new URL("./host-account.fixture.ts", import.meta.url)), directory, JSON.stringify({ op, ...options })], { env: { PATH }, encoding: "utf8", timeout: 180_000 });
    assert.equal(done.status, 0, done.stderr);
    return JSON.parse(done.stdout.trim().split("\n").at(-1)!) as Said;
  };
  return { run, forget: () => rmSync(join(directory, "config"), { recursive: true, force: true }) };
};
const things = { worker: "Worker shop", bucket: "R2 bucket shop-cache", token: "Access service token shop-agents", app: "Access application shop",
  bypass: "Access application for shop's /git", workflow: "Workflow shop", push: "Workflow shop-push", images: "Container images shop-ci-images" };

for (const [theirs, what] of Object.entries(things)) test(`setup stops at someone's own ${what} and changes nothing; teardown leaves it`, t => {
  const { run } = account(t), before = run("teardown", { theirs: [theirs] });
  for (const [op, last] of [["teardown", before], ["plan"], ["setup"], ["teardown"]] as [string, Said?][]) {
    const { error = "", changes, has } = last ?? run(op);
    assert.ok(error.includes(op === "teardown" ? "Nothing was deleted." : "Nothing was changed."), `${op}: ${error}`);
    assert.ok(error.toLowerCase().includes(`  ${what.toLowerCase()}`), `${op}: ${error}`);
    assert.doesNotMatch(error, /--adopt/);
    assert.deepEqual([changes, has], [[], before.has], op);
  }
});

test("a host the state holds is set up again and torn down whole, with its images and snapshots, beside someone's own things", t => {
  const { run } = account(t);
  assert.equal(run("setup").error, undefined);
  assert.equal(run("setup", { theirs: ["runs"] }).error, undefined);
  const { error, has, done } = run("teardown", { theirs: ["other"] });
  assert.deepEqual([error, has], [undefined, ["bucket shop", "image effectci-workspace-shop-abcdefgh2345:old", "snapshot", "worker shop-front"]]);
  assert.deepEqual(done.left, ["Container image effectci-workspace-shop-abcdefgh2345:old"]);
  // And its name is free again.
  assert.equal(run("setup").error, undefined);
});

for (const stopAfter of ["PUT /workflows/shop", "POST /r2/buckets"]) test(`a setup stopped right after ${stopAfter} is finished by the next one`, t => {
  const { run } = account(t);
  assert.equal((run("setup", { stopAfter }) as { stopped?: boolean }).stopped, true);
  assert.equal(run("setup").error, undefined);
  assert.deepEqual(run("teardown").has, []);
});

for (const [stopAfter, what, left] of [["POST /access/apps", "Access application shop", ["app shop"]], ["POST /access/service_tokens", "Access service token shop-agents", []]] as const) test(`a setup stopped before the state had the id of its ${what}: the next one names it; teardown ${left.length ? "names it too" : "deletes it"}`, t => {
  const { run } = account(t);
  assert.equal((run("setup", { stopAfter }) as { stopped?: boolean }).stopped, true);
  const { error = "", changes } = run("setup");
  assert.ok(error.includes("Nothing was changed.") && error.includes(what), error);
  assert.deepEqual(changes, []);
  const { done, has } = run("teardown");
  assert.deepEqual([done.left, has], [left.length ? [what] : [], left]);
});

test("without its state, a live host is neither taken over nor torn down", t => {
  const { run, forget } = account(t);
  const { has } = run("setup");
  forget();
  for (const op of ["setup", "teardown"]) {
    const stopped = run(op);
    assert.match(stopped.error!, /\n {2}Worker shop\n {2}R2 bucket shop-cache\n {2}Access service token shop-agents\n {2}Access application shop\n {2}Access application for shop's \/git\n {2}Workflow shop\n {2}Workflow shop-push\n/);
    assert.deepEqual([stopped.changes, stopped.has], [[], has]);
  }
});

test("another project whose name gives the same host stops, unless it asks for that host by name", t => {
  const { run } = account(t);
  const { has, error } = run("setup", { unclaimed: true });
  assert.equal(error, undefined);
  for (const op of ["plan", "setup", "teardown"]) {
    const stopped = run(op, { unclaimed: true });
    assert.match(stopped.error!, /Host shop is already set up, and this project's Git remotes don't point at it[^]*--name shop/, op);
    assert.deepEqual([stopped.changes, stopped.has], [[], has], op);
  }
  assert.equal(run("setup").error, undefined);
});
