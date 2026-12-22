// The branch a repository protects is its default one: the first branch pushed to it, and no push changes it.
// A real `git` client, and real Git storage that answers like Artifacts (git-host.test-support.ts).
import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { artifactsRunId, queueRunId } from "./artifacts-push.ts";
import { git, setup } from "./git-host.test-support.ts";

const protects = /remote: effect-ci: (\S+) is new, and (\S+) is its protected branch/;

test("a project on master: its first push makes master the protected branch, and a main pushed later is an ordinary one", async t => {
  const { work, commit, push, run, remote, storageHead, storageGit, started, close } = await setup();
  t.after(close);
  const first = commit("first");
  let result = await push("HEAD:refs/heads/master");
  assert.equal(result.status, 0, result.output);
  assert.deepEqual(result.output.match(protects)?.slice(1), ["app", "master"], result.output);
  assert.match(result.output, /remote: effect-ci: ✓ master → \w{7}/);
  assert.ok(started.includes(queueRunId("app", first)), "it went through the queue");
  assert.equal(storageHead("refs/heads/master"), first);

  // Protected: a red commit doesn't land, and nobody deletes it.
  commit("broken change");
  result = await push("HEAD:refs/heads/master");
  assert.match(result.output, /! \[remote rejected\] HEAD -> master \(checks failed/, result.output);
  result = await push(":refs/heads/master");
  assert.match(result.output, /master is protected: it cannot be deleted/, result.output);
  assert.equal(storageHead("refs/heads/master"), first);

  // main moves at once, red or not: it's a branch like any other here, also once it was deleted and pushed again.
  for (const _ of [1, 2]) {
    const red = git(work, "rev-parse", "HEAD");
    result = await push("HEAD:refs/heads/main");
    assert.doesNotMatch(result.output, protects);
    assert.equal(storageHead("refs/heads/main"), red);
    assert.ok(started.includes(artifactsRunId("app", red)));
    assert.equal((await push(":refs/heads/main")).status, 0);
  }
  assert.equal(storageGit("symbolic-ref", "HEAD"), "refs/heads/master");
  const clone = join(work, "..", "clone");
  assert.equal((await run(work, ["clone", "--quiet", remote, clone])).status, 0);
  assert.equal(git(clone, "branch", "--show-current"), "master");
});

test("a first push whose checks fail still sets the protected branch: the next push can't take another past its checks", async t => {
  const { commit, push, storageHead, storageGit, close } = await setup();
  t.after(close);
  commit("broken from the start");
  assert.notEqual((await push("HEAD:refs/heads/master")).status, 0);
  assert.equal(storageHead("refs/heads/master"), undefined);
  assert.notEqual((await push("HEAD:refs/heads/master")).status, 0);
  assert.equal(storageHead("refs/heads/master"), undefined);
  assert.equal(storageGit("symbolic-ref", "HEAD"), "refs/heads/master");
});

test("two first pushes at once: one branch is protected, the other is an ordinary one", async t => {
  const { commit, push, storageHead, storageGit, close } = await setup();
  t.after(close);
  const red = commit("broken");
  const results = await Promise.all(["one", "two"].map(name => push(`HEAD:refs/heads/${name}`)));
  assert.equal(results.filter(({ output }) => protects.test(output)).length, 1, results.map(({ output }) => output).join("\n"));
  const head = storageGit("symbolic-ref", "--short", "HEAD"), other = head === "one" ? "two" : "one";
  assert.equal(storageHead(`refs/heads/${head}`), undefined, "the protected one never held the red commit");
  assert.equal(storageHead(`refs/heads/${other}`), red);
});

test("several branches in a first push: main is protected, else master, else the first", async t => {
  for (const [names, expected] of [[["a", "main", "master"], "main"], [["a", "master"], "master"], [["b", "a"], undefined]] as const) {
    const { commit, push, storageGit, close } = await setup();
    t.after(close);
    commit("first");
    const result = await push(...names.map(name => `HEAD:refs/heads/${name}`));
    assert.equal(result.status, 0, result.output);
    const head = storageGit("symbolic-ref", "--short", "HEAD");
    if (expected) assert.equal(head, expected); else assert.ok((names as ReadonlyArray<string>).includes(head));
  }
});

test("a repository that exists keeps main: a push to master says why nothing lands, until main has a commit", async t => {
  const { commit, push, environment, storageHead, storageGit, close } = await setup();
  t.after(close);
  await environment.ARTIFACTS.create("app", { setDefaultBranch: "main" });
  commit("first");
  let result = await push("HEAD:refs/heads/master");
  assert.equal(result.status, 0, result.output);
  assert.doesNotMatch(result.output, protects);
  assert.match(result.output, /nothing lands from master: this repository's protected branch is main, which has no commit yet\. To land there: git push <remote> master:main/);
  assert.equal(storageGit("symbolic-ref", "HEAD"), "refs/heads/main");
  assert.equal((await push("HEAD:refs/heads/main")).status, 0);
  assert.ok(storageHead("refs/heads/main"));
  commit("second");
  result = await push("HEAD:refs/heads/master");
  assert.doesNotMatch(result.output, /nothing lands/);
});

test("a first push without a branch that can be protected creates nothing and says so", async t => {
  const { work, commit, push, close } = await setup();
  t.after(close);
  commit("first");
  git(work, "tag", "v1");
  const tag = await push("v1");
  assert.match(tag.output, /! \[remote rejected\] v1 -> v1 \(push main \(or master\) first: a new repository's first branch becomes its protected one\)/, tag.output);
  // Artifacts takes no such name for a default branch.
  assert.match((await push("HEAD:refs/heads/fix#12")).output, /push main \(or master\) first/);
  const result = await push("HEAD:refs/heads/trunk", "v1");
  assert.equal(result.status, 0, result.output);
  assert.equal(result.output.match(protects)?.[2], "trunk");
});
