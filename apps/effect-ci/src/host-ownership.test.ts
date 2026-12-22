// Setup and teardown touch only what is the host's own. A name proves nothing: another thing can have it already.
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
const stops = (result: Said, message: RegExp) => {
  assert.match(result.error ?? JSON.stringify(result), message);
  assert.deepEqual(result.changes, []);
};

test("setup never takes over someone's own bucket, with --adopt or without", t => {
  const { run } = account(t);
  for (const op of ["plan", "setup", "adopt"]) stops(run(op, { theirs: op === "plan" ? ["bucket"] : [] }), /nothing shows that it belongs to an Effect CI host\. Nothing was changed\.\n {2}R2 bucket shop-cache\n[^]*ci setup --name <worker>/);
  assert.deepEqual(run("teardown").has, ["bucket shop-cache"]);
});

test("a host's own bucket is recognised, by the record and by the host's Worker", t => {
  const { run, forget } = account(t);
  assert.equal(run("setup").error, undefined);
  assert.equal(run("setup").error, undefined);
  forget();
  assert.equal(run("adopt", { env: { EFFECT_CI_SERVICE_TOKEN_VERSION: "2" } }).error, undefined);
});
