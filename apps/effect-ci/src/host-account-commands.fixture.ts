import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";

export interface Said { done?: any; error?: string; said: string[]; changes: string[]; has: string[]; contexts: string[] }
/** A fake account and a computer, for a series of commands. `forget`: another computer, without the record. */
export const account = (t: TestContext) => {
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
