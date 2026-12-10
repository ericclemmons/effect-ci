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
