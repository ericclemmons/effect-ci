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
  bypass: "Access application for shop's /git", workflow: "Workflow shop", push: "Workflow shop-push" };

for (const [theirs, what] of Object.entries(things)) test(`setup stops at someone's own ${what} and changes nothing; teardown leaves it`, t => {
  const { run } = account(t), before = run("teardown", { theirs: [theirs] });
  for (const [op, last] of [["teardown", before], ["plan"], ["setup"], ["adopt"], ["teardown"]] as [string, Said?][]) {
    const { error = "", changes, has } = last ?? run(op);
    assert.ok(error.includes(op === "teardown" ? "Nothing was deleted." : "Nothing was changed."), `${op}: ${error}`);
    assert.ok(error.toLowerCase().includes(`  ${what.toLowerCase()}`), `${op}: ${error}`);
    assert.doesNotMatch(error, /--adopt/);
    assert.deepEqual([changes, has], [[], before.has], op);
  }
});

test("a host the state holds is set up again and torn down whole, beside someone's own things", t => {
  const { run } = account(t);
  assert.equal(run("setup").error, undefined);
  assert.equal(run("setup").error, undefined);
  const { error, has } = run("teardown", { theirs: ["other"] });
  assert.deepEqual([error, has], [undefined, ["bucket shop", "worker shop-front"]]);
});

test("without its state, a live host is neither taken over nor torn down", t => {
  const { run, forget } = account(t);
  const { has } = run("setup");
  forget();
  for (const op of ["setup", "adopt", "teardown"]) {
    const stopped = run(op);
    assert.match(stopped.error!, /\n {2}Worker shop\n {2}R2 bucket shop-cache\n {2}Access service token shop-agents\n {2}Access application shop\n {2}Access application for shop's \/git\n {2}Workflow shop\n {2}Workflow shop-push\n/);
    assert.deepEqual([stopped.changes, stopped.has], [[], has]);
  }
});
