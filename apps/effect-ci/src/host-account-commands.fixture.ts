import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
    const { PATH, SETUP_CODE } = process.env;
    const done = spawnSync(process.execPath, [fileURLToPath(new URL("./host-account.fixture.ts", import.meta.url)), directory, JSON.stringify({ op, ...options })], { env: { PATH, ...(SETUP_CODE ? { SETUP_CODE } : {}) }, encoding: "utf8", timeout: 180_000 });
    assert.equal(done.status, 0, done.stderr);
    return JSON.parse(done.stdout.trim().split("\n").at(-1)!) as Said;
  };
  /** The record as an earlier version of setup left it. */
  const earlier = (fqn: string, change: (row: any) => void) => {
    const file = join(directory, "config/effect-ci/alchemy/state/EffectCI/shop", `${fqn}.json`), row = JSON.parse(readFileSync(file, "utf8"));
    change(row);
    writeFileSync(file, JSON.stringify(row));
  };
  // By hand, on Cloudflare: the state still has it all.
  return { run, earlier, empty: () => rmSync(join(directory, "account.json"), { force: true }), forget: () => rmSync(join(directory, "config"), { recursive: true, force: true }) };
};

/** What setup makes for a host called `shop`, as setup and teardown name it. */
export const things = { worker: "Worker shop", bucket: "R2 bucket shop-cache", token: "Access service token shop-agents", app: "Access application shop",
  bypass: "Access application for shop's /git", workflow: "Workflow shop", push: "Workflow shop-push", images: "Container images shop-ci-images" };

/** Stops, names all of `list` (and nothing more), and changes nothing. */
export const stops = ({ error = "", changes }: Said, list: ReadonlyArray<string>) => {
  assert.match(error, /Nothing was (changed|deleted)\./);
  assert.deepEqual([...error.matchAll(/^ {2}(?!ci )(.+)$/gm)].map(([, thing]) => thing), list);
  assert.doesNotMatch(error, /teardown.*--yes/);
  assert.deepEqual(changes, []);
};
