// Setup and teardown touch only what the deployment state holds. What else has a name the host uses is someone's own.
import assert from "node:assert/strict";
import test from "node:test";
import { account, things, type Said } from "./host-account-commands.fixture.ts";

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
