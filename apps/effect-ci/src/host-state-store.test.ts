import assert from "node:assert/strict";
import test from "node:test";
import { account } from "../models/ownership/account.ts";

// `EFFECT_CI_STATE_STORE=cloudflare` on an account that has no State Store: setup uploads its Worker first. The fake account runs what was uploaded.
test("setup deploys the account's State Store, and the next setup finds the host in it", async () => {
  const { run } = account(), env = { EFFECT_CI_STATE_STORE: "cloudflare" };
  const first = await run({ op: "setup", env });
  assert.equal(first.error, undefined, first.said.join("\n"));
  assert.equal(first.changes.filter(change => change === "PUT /workers/scripts/alchemy-state-store").length, 1);
  assert.ok(first.has.includes("worker alchemy-state-store") && first.has.includes("worker shop"), first.has.join("\n"));
  const again = await run({ op: "setup", env });
  assert.equal(again.error, undefined, again.said.join("\n"));
  assert.deepEqual(again.changes.filter(change => change.includes("alchemy-state-store") || change.startsWith("POST")), []);
});
