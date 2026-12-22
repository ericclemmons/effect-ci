// The host's rebase against real git: the pack it writes unpacks in a real
// repository, passes fsck, and holds the files git's own rebase would.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { gitReader } from "./git-reader.test-support.ts";
import { rebase, writePack } from "./rebase.ts";

const git = (cwd: string, args: string[], input?: Uint8Array) =>
  execFileSync("git", args, { cwd, encoding: "utf8", ...(input ? { input } : {}), stdio: ["pipe", "pipe", "pipe"] }).trim();

const repository = () => {
  const dir = mkdtempSync(join(tmpdir(), "effect-ci-rebase-"));
  git(dir, ["init", "--quiet", "-b", "main"]);
  for (const [key, value] of [["user.name", "agent"], ["user.email", "agent@example.invalid"], ["commit.gpgsign", "false"]]) git(dir, ["config", key!, value!]);
  const commit = (message: string, files: Record<string, string | null>) => {
    for (const [path, content] of Object.entries(files)) {
      if (content === null) git(dir, ["rm", "--quiet", path]);
      else { mkdirSync(dirname(join(dir, path)), { recursive: true }); writeFileSync(join(dir, path), content); git(dir, ["add", path]); }
    }
    git(dir, ["commit", "--quiet", "--allow-empty", "-m", message]);
    return git(dir, ["rev-parse", "HEAD"]);
  };
  return { dir, commit, close: () => rmSync(dir, { recursive: true, force: true }) };
};

test("rebase: two agents' commits off the same main stack, files from both, history kept", async t => {
  const { dir, commit, close } = repository();
  t.after(close);
  const base = commit("base", { "README.md": "hi\n", "src/a.ts": "a\n", "src/b.ts": "b\n", "docs/x.md": "x\n" });
  const ours = commit("ahead in the queue", { "src/a.ts": "a2\n", "docs/new.md": "new\n" });
  git(dir, ["checkout", "--quiet", "-b", "agent", base]);
  commit("agent one", { "src/b.ts": "b2\n" });
  const after = commit("agent two", { "docs/x.md": null, "lib/c.ts": "c\n" });

  const result = await rebase(gitReader(dir), ours, base, after);
  assert.equal(result.kind, "rebased");
  if (result.kind !== "rebased") return;
  git(dir, ["unpack-objects", "-q"], await writePack(result.objects.values()));
  git(dir, ["update-ref", "refs/heads/rebased", result.head]);
  git(dir, ["fsck", "--strict", "--no-dangling"]);
  assert.deepEqual(git(dir, ["log", "--format=%s", "rebased"]).split("\n"), ["agent two", "agent one", "ahead in the queue", "base"]);
  assert.deepEqual(git(dir, ["ls-tree", "-r", "--name-only", "rebased"]).split("\n"), ["README.md", "docs/new.md", "lib/c.ts", "src/a.ts", "src/b.ts"]);
  assert.equal(git(dir, ["show", "rebased:src/a.ts"]), "a2");
  assert.equal(git(dir, ["show", "rebased:src/b.ts"]), "b2");
  // Git's own rebase lands on the same files.
  git(dir, ["rebase", "--quiet", "--onto", ours, base, "agent"]);
  assert.equal(git(dir, ["rev-parse", "rebased^{tree}"]), git(dir, ["rev-parse", "agent^{tree}"]));
  // Same inputs, same commit: a rebuild after a crash finds the same run.
  const again = await rebase(gitReader(dir), ours, base, after);
  assert.equal(again.kind === "rebased" && again.head, result.head);
});

test("rebase: a file both sides changed is a conflict, named", async t => {
  const { dir, commit, close } = repository();
  t.after(close);
  const base = commit("base", { "src/a.ts": "a\n" });
  const ours = commit("ahead", { "src/a.ts": "ours\n" });
  git(dir, ["checkout", "--quiet", "-b", "agent", base]);
  const after = commit("agent", { "src/a.ts": "theirs\n" });
  assert.deepEqual(await rebase(gitReader(dir), ours, base, after), { kind: "conflict", path: "src/a.ts" });
  // The same change on both sides is no conflict.
  git(dir, ["checkout", "--quiet", "-b", "same", base]);
  const same = commit("same", { "src/a.ts": "ours\n" });
  assert.equal((await rebase(gitReader(dir), ours, base, same)).kind, "rebased");
});

test("rebase: a commit main already has is left out, as git rebase does", async t => {
  const { dir, commit, close } = repository();
  t.after(close);
  /** Rebases `before..after` onto `onto` as the host does; its subjects from the top, down to `onto`. */
  const subjects = async (onto: string, before: string, after: string) => {
    const result = await rebase(gitReader(dir), onto, before, after);
    if (result.kind !== "rebased") return result;
    if (result.objects.size) git(dir, ["unpack-objects", "-q"], await writePack(result.objects.values()));
    // Git's own rebase of the same commits holds the same ones, and the same files.
    git(dir, ["checkout", "--quiet", "--detach", after]);
    git(dir, ["rebase", "--quiet", onto]);
    const log = (head: string) => git(dir, ["log", "--format=%s", `${onto}..${head}`]).split("\n").filter(Boolean);
    assert.equal(git(dir, ["rev-parse", `${result.head}^{tree}`]), git(dir, ["rev-parse", "HEAD^{tree}"]));
    assert.deepEqual(log(result.head), log("HEAD"));
    return { head: result.head, log: log(result.head) };
  };
  const on = (parent: string, message: string, files: Record<string, string | null>) => { git(dir, ["checkout", "--quiet", "--detach", parent]); return commit(message, files); };

  const base = commit("base", { "a.txt": "1\n", "b.txt": "1\n" });
  const x = on(base, "x", { "a.txt": "2\n" }), y = on(x, "y", { "b.txt": "2\n" });
  assert.deepEqual(await subjects(x, base, y), { head: y, log: ["y"] }, "x landed as it is: y is on top of it already");
  assert.deepEqual(await subjects(y, base, x), { head: y, log: [] }, "nothing is left of x");

  const z = on(base, "z", { "z.txt": "z\n" });
  const moved = await rebase(gitReader(dir), z, base, x);
  assert.equal(moved.kind, "rebased");
  if (moved.kind !== "rebased") return;
  git(dir, ["unpack-objects", "-q"], await writePack(moved.objects.values()));
  assert.deepEqual((await subjects(moved.head, base, y) as { log: string[] }).log, ["y"], "x landed behind z, as a new commit");
  const again = on(moved.head, "x's file again", { "a.txt": "3\n" });
  assert.deepEqual((await subjects(again, base, y) as { log: string[] }).log, ["y"], "x is there, though its file changed since");
  const undone = on(moved.head, "revert x", { "a.txt": "1\n" });
  assert.deepEqual((await subjects(undone, base, y) as { log: string[] }).log, ["y"], "x was landed and taken back: it stays out");

  // The same author, time and message, another change: `git commit --amend`.
  git(dir, ["checkout", "--quiet", "--detach", x]);
  writeFileSync(join(dir, "more.txt"), "more\n");
  git(dir, ["add", "."]); git(dir, ["commit", "--quiet", "--amend", "--no-edit"]);
  const amended = git(dir, ["rev-parse", "HEAD"]);
  assert.deepEqual((await subjects(moved.head, base, amended) as { log: string[] }).log, ["x"], "what the amend added still lands");

  const empty = on(base, "run it again", {});
  const kept = await rebase(gitReader(dir), z, base, empty);
  assert.equal(kept.kind === "rebased" && kept.head !== z, true, "an empty commit pushed on purpose lands");
});

test("rebase: a folder or commit Artifacts doesn't have stops it, whichever side it is on; one that was only late doesn't", async t => {
  const { dir, commit, close } = repository();
  t.after(close);
  const base = commit("base", { "README.md": "hi", "tests/a.test.ts": "a", "tests/b.test.ts": "b", "src/a.ts": "a" });
  const middle = commit("main moved", { "src/a.ts": "a2" }), ours = commit("main moved again", { "tests/new.test.ts": "new" });
  git(dir, ["checkout", "--quiet", "-b", "agent", base]);
  const after = commit("agent", { "tests/a.test.ts": "a2" });
  const real = gitReader(dir), at = (name: string) => git(dir, ["rev-parse", name]);
  const good = await rebase(real, ours, base, after);
  assert.ok(good.kind === "rebased");
  const sides: ReadonlyArray<readonly [string, string]> = [["tests/", `${ours}:tests`], ["tests/", `${base}:tests`], ["tests/", `${after}:tests`],
    ["the root folder", `${ours}^{tree}`], ["the root folder", `${base}^{tree}`], ["the root folder", `${after}^{tree}`]];
  await Promise.all([
    ...sides.flatMap(([what, name]) => [null, []].map(async answer => assert.deepEqual(
      await rebase({ ...real, readTree: async hash => hash === at(name) ? answer : real.readTree(hash) }, ours, base, after), { kind: "unreadable", what }, name))),
    ...[ours, middle, base, after].map(async missing => assert.deepEqual(
      await rebase({ ...real, readCommit: async hash => hash === missing ? null : real.readCommit(hash) }, ours, base, after),
      { kind: "unreadable", what: `commit ${missing.slice(0, 7)}` })),
    ...sides.map(async ([, name]) => {
      let late = 2;
      const result = await rebase({ ...real, readTree: async hash => hash === at(name) && late-- > 0 ? null : real.readTree(hash) }, ours, base, after);
      assert.equal(result.kind === "rebased" && result.head, good.head, name);
    }),
  ]);
});

test("rebase: a listing that came back short is read again, and one that stays short stops it", async t => {
  const { dir, commit, close } = repository();
  t.after(close);
  const base = commit("base", { "tests/a.test.ts": "a", "tests/b.test.ts": "b" });
  const ours = commit("main moved", { "tests/new.test.ts": "new" });
  git(dir, ["checkout", "--quiet", "-b", "agent", base]);
  const after = commit("agent", { "tests/a.test.ts": "a2" });
  const real = gitReader(dir), theirs = git(dir, ["rev-parse", `${after}:tests`]);
  const good = await rebase(real, ours, base, after);
  for (const times of [1, 3]) {
    let left = times;
    const result = await rebase({ ...real, readTree: async hash => {
      const entries = await real.readTree(hash);
      return hash === theirs && left-- > 0 ? entries!.filter(entry => entry.name !== "a.test.ts") : entries;
    } }, ours, base, after);
    if (times === 1) assert.deepEqual(result, good); else assert.deepEqual(result, { kind: "unreadable", what: "tests/" });
  }
});

test("rebase: a change main took over, then undone by the same push, is undone on main too, as git rebase does", async t => {
  const { dir, commit, close } = repository();
  t.after(close);
  const base = commit("base", { "a.txt": "a", "b.txt": "b" });
  const ours = commit("main's own", { "a.txt": "a2", "b.txt": "b2" });
  git(dir, ["checkout", "--quiet", "-b", "agent", base]);
  commit("change", { "a.txt": "a2" });
  const after = commit("undo", { "a.txt": "a" });
  const result = await rebase(gitReader(dir), ours, base, after);
  assert.ok(result.kind === "rebased", JSON.stringify(result));
  git(dir, ["unpack-objects", "-q"], await writePack(result.objects.values()));
  git(dir, ["rebase", "--quiet", "--onto", ours, base, "agent"]);
  assert.equal(git(dir, ["rev-parse", `${result.head}^{tree}`]), git(dir, ["rev-parse", "agent^{tree}"]));
});
