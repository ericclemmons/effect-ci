// A repository connected with `ci connect github`: someone pushes to GitHub, and the host copies the commit into its own
// repository as `git push` to it would, then reports the run on GitHub. Real `git` on both sides: GitHub is a plain Git
// server (git http-backend speaks protocol v2 as GitHub does), the host is its real Git endpoint. Only GitHub's API is a stand-in.
import assert from "node:assert/strict";
import test from "node:test";
import { git, setup } from "./git-host.test-support.ts";
import { mirrorPush, type GitHubApp, type GitHubPush } from "./github-mirror.ts";

const app: GitHubApp = { id: 1, slug: "effect-ci-test", privateKey: "unused: the test hands a token", webhookSecret: "secret" };

test("a push to GitHub runs on the host, and GitHub gets the result as the commit's status", { timeout: 120_000 }, async t => {
  const { work, commit, run, plainRemote, port, storageHead, close } = await setup();
  t.after(close);
  const github = plainRemote("github-app"), origin = `http://127.0.0.1:${port}`;
  const statuses: Array<{ sha: string; state: string; description: string; target_url: string }> = [];
  const call: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname !== "api.github.com") return fetch(input, init);
    assert.equal(new Headers(init?.headers).get("authorization"), "Bearer repo-token");
    const status = JSON.parse(String(init?.body))
    // GitHub is slow to take "running" sometimes; the result must still be the status it shows last.
    if (status.description === "checks are running") await new Promise(resolve => setTimeout(resolve, 300));
    statuses.push({ sha: url.pathname.split("/").pop()!, ...status });
    return new Response("{}", { status: 201 });
  };
  const mirror = { host: (request: Request) => fetch(request), origin, fetch: call };
  const pushed = async (ref: string): Promise<GitHubPush> => {
    const after = git(work, "rev-parse", "HEAD");
    assert.equal((await run(work, ["push", "--quiet", github, `HEAD:${ref}`])).status, 0);
    return { delivery: after, installation: 7, repository: "ada/app", repo: "app", cloneUrl: github, defaultBranch: "main", ref, after };
  };
  // A status sent late still lands: wait for them all before reading the last one.
  const mirrored = async (push: GitHubPush) => { const outcome = await mirrorPush(app, push, mirror, "repo-token"); await new Promise(resolve => setTimeout(resolve, 400)); return outcome; };
  const last = (sha: string) => statuses.filter(status => status.sha === sha).at(-1)!;

  // The first push creates the host's repository, with GitHub's default branch, and lands main.
  const first = commit("first");
  let outcome = await mirrored(await pushed("refs/heads/main"));
  assert.equal(outcome.state, "success", outcome.description);
  assert.equal(storageHead("refs/heads/main"), first);
  assert.equal(statuses[0]!.state, "pending");
  assert.deepEqual({ ...last(first), description: undefined }, { sha: first, state: "success", context: "Effect CI", description: undefined, target_url: outcome.url });
  assert.match(outcome.url!, /\/runs\//);

  // A branch: copied with only what the host lacks, and a red one is a failure on GitHub, stored all the same.
  git(work, "checkout", "--quiet", "-b", "feature");
  const green = commit("feature work");
  outcome = await mirrored(await pushed("refs/heads/feature"));
  assert.equal(outcome.state, "success", outcome.description);
  assert.equal(storageHead("refs/heads/feature"), green);
  const red = commit("broken feature");
  outcome = await mirrored(await pushed("refs/heads/feature"));
  assert.equal(outcome.state, "failure");
  assert.match(outcome.description, /✗ feature \w{7}: checks failed/);
  assert.equal(last(red).state, "failure");
  assert.equal(storageHead("refs/heads/feature"), red);

  // GitHub's main may move to a red commit; the host's main doesn't, and GitHub hears why.
  git(work, "checkout", "--quiet", "main");
  const broken = commit("broken change");
  outcome = await mirrored(await pushed("refs/heads/main"));
  assert.equal(outcome.state, "failure");
  assert.equal(last(broken).state, "failure");
  assert.equal(storageHead("refs/heads/main"), first);

  // A delivery GitHub sends again finds the commit there already.
  outcome = await mirrored({ delivery: "again", installation: 7, repository: "ada/app", repo: "app", cloneUrl: github, defaultBranch: "main", ref: "refs/heads/feature", after: red });
  assert.equal(outcome.state, "success");
  assert.equal(outcome.description, "the host has this commit already");
});
