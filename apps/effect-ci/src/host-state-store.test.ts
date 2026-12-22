import assert from "node:assert/strict";
import test from "node:test";
import { account } from "./host-account-commands.fixture.ts";

// `EFFECT_CI_STATE_STORE=cloudflare` on an account that has no State Store: setup uploads its Worker first. The fake account runs what was uploaded.
test("setup deploys the account's State Store, and the next setup finds the host in it", t => {
  const { run } = account(t), env = { EFFECT_CI_STATE_STORE: "cloudflare" };
  const first = run("setup", { env });
  assert.equal(first.error, undefined, first.said.join("\n"));
  assert.equal(first.changes.filter(change => change === "PUT /workers/scripts/alchemy-state-store").length, 1);
  assert.ok(first.has.includes("worker alchemy-state-store") && first.has.includes("worker shop"), first.has.join("\n"));
  const again = run("setup", { env });
  assert.equal(again.error, undefined, again.said.join("\n"));
  assert.deepEqual(again.changes.filter(change => change.includes("alchemy-state-store") || change.startsWith("POST")), []);
});
