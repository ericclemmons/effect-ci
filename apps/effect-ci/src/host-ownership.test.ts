// Setup and teardown touch only what the deployment state holds. What else has a name the host uses is someone's own.
import assert from "node:assert/strict";
import test from "node:test";
import { account, type Said } from "./host-account-commands.fixture.ts";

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
