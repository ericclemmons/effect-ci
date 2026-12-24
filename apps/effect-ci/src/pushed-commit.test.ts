// The commit a push ends in, from packs that Git itself makes.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pushedParents } from "./pushed-commit.ts";

test("a pushed commit names its parents only when the pack starts with that very commit", async t => {
  const dir = mkdtempSync(join(tmpdir(), "effect-ci-pushed-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=a", "-c", "user.email=a@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd: dir, encoding: "utf8" }).trim();
  const commit = (name: string, message = name) => { writeFileSync(join(dir, name), name.repeat(500)); git("add", "."); git("commit", "-qm", message); return git("rev-parse", "HEAD"); };
  /** What `git push` sends of `after` to somebody who has `before`. */
  const pack = (after: string, before: string) => new Uint8Array(spawnSync("git", ["pack-objects", "--revs", "--stdout", "--thin", "-q"], { cwd: dir, input: `${after}\n^${before}\n` }).stdout);
  git("init", "-q", "-b", "main");
  // A message that looks like a header, and is long enough for a size of three bytes.
  const first = commit("one"), second = commit("two", `two\n\nparent ${"f".repeat(40)}\n${"words ".repeat(1000)}`), third = commit("three");
  assert.deepEqual(await pushedParents(pack(second, first), second), [first]);
  assert.deepEqual(await pushedParents(pack(third, first), third), [second], "two commits: only the last one's");
  git("checkout", "-qb", "side", first);
  commit("side");
  git("merge", "-q", "--no-edit", third);
  const merged = git("rev-parse", "HEAD");
  assert.deepEqual((await pushedParents(pack(merged, third), merged))?.[1], third);

  const sent = pack(second, first);
  assert.equal(await pushedParents(sent, third), undefined, "another commit");
  assert.equal(await pushedParents(sent.subarray(0, 60), second), undefined, "cut off");
  assert.equal(await pushedParents(pack(git("rev-parse", `${second}^{tree}`), first), second), undefined, "no commit in it");
  assert.equal(await pushedParents(new TextEncoder().encode("PACK"), second), undefined);
  assert.equal(await pushedParents(new Uint8Array(), second), undefined);
});
