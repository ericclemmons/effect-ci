import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import test from "node:test";

const examples = readdirSync("examples", { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name).sort();

// Every example in exactly one group, a test each, so test shards can share them (scripts/test.ts).
const groups = 6;
for (let group = 0; group < groups; group++) test(`documented recipe plans are independent of the enclosing main CI event (${group + 1}/${groups})`, () => {
  const selected = examples.filter((_, index) => index % groups === group);
  assert.ok(selected.length > 0, "no arguments would check every example");
  const result = spawnSync(process.execPath, ["scripts/check-example-plans.ts", ...selected], {
    encoding: "utf8", timeout: 120_000,
    env: { ...process.env, EFFECT_CI_NATIVE_PREPARE: "1", EFFECT_CI_EVENT: "push",
      GITHUB_EVENT_NAME: "push", GITHUB_REF: "refs/heads/main",
      EFFECT_CI_REVISION: "a".repeat(40), GITHUB_SHA: "a".repeat(40),
      GITHUB_REPOSITORY: "fixture/enclosing-monorepo" },
  });
  assert.equal(result.status, 0, result.error?.message ?? result.stderr ?? result.stdout);
});
