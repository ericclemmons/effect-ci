// The branch a repository protects is its project's default one, whichever is pushed first, and no push changes it: ../domain/landing/protected.ts.
// A real `git` client, and real Git storage that answers like Artifacts (git-host.test-support.ts).
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import test from "node:test";
import { withCi, withGit } from "../domain/landing/protected.ts";
import { artifactsRunId, queueRunId } from "./artifacts-push.ts";
import { git, setup } from "./git-host.test-support.ts";

type Context = Awaited<ReturnType<typeof setup>>;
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

/** Nothing red lands on `name`, and nobody deletes it; good commits land. */
const isProtected = async ({ commit, push, storageHead }: Context, name: string) => {
  const good = commit(`good on ${name}`);
  let result = await push(`HEAD:refs/heads/${name}`);
  assert.equal(result.status, 0, result.output);
  commit("broken change");
  result = await push(`HEAD:refs/heads/${name}`);
  assert.notEqual(result.status, 0);
  assert.match(result.output, /checks failed/, result.output);
  result = await push(`:refs/heads/${name}`);
  assert.match(result.output, new RegExp(`${name} is protected: it cannot be deleted`), result.output);
  assert.equal(storageHead(`refs/heads/${name}`), good);
};

/** `ci push` of the branch checked out in `work`. */
const ciPush = ({ dir, work, port, run }: Context) =>
  run(work, [join(import.meta.dirname, "../../../packages/cli/src/effect-ci.ts"), "push", "--format=text"], { command: process.env.EFFECT_CI_CLI_NODE ?? process.execPath, env: {
    PATH: process.env.PATH!, HOME: dir, GIT_CONFIG_GLOBAL: join(dir, "gitconfig"), EFFECT_CI_NO_LOCAL: "1",
    EFFECT_CI_REMOTE_URL: `http://127.0.0.1:${port}`, EFFECT_CI_REMOTE_TOKEN: "push-token" } });

/** An `origin` whose default branch is `name`, on a server of its own. */
const addOrigin = ({ dir, work }: Context, name: string, commit: string) => {
  const origin = join(dir, "origin.git");
  git(work, "init", "--quiet", "--bare", "-b", name, origin);
  git(work, "push", "--quiet", origin, `${commit}:refs/heads/${name}`);
  git(work, "remote", "add", "origin", origin);
};

test("two first pushes at once: main is protected, and so it stays", async t => {
  const context = await setup();
  t.after(context.close);
  context.commit("broken");
  const results = await Promise.all(["one", "main"].map(name => context.push(`HEAD:refs/heads/${name}`)));
  assert.equal(results.filter(({ output }) => protects.test(output)).length, 1, results.map(({ output }) => output).join("\n"));
  assert.equal(context.storageHead("refs/heads/main"), undefined);
  await isProtected(context, "main");
});

test("a repository that exists keeps main: a push to master says why nothing lands, until main has a commit", async t => {
  const { commit, push, environment, storageHead, storageGit, close } = await setup();
  t.after(close);
  await environment.ARTIFACTS.create("app", { setDefaultBranch: "main" });
  commit("first");
  let result = await push("HEAD:refs/heads/master");
  assert.equal(result.status, 0, result.output);
  assert.doesNotMatch(result.output, protects);
  assert.match(result.output, /nothing lands from master: this repository's protected branch is main, which has no commit yet\. If master is what you deploy: git push <remote> master:main/);
  assert.equal(storageGit("symbolic-ref", "HEAD"), "refs/heads/main");
  assert.equal((await push("HEAD:refs/heads/main")).status, 0);
  assert.ok(storageHead("refs/heads/main"));
  commit("second");
  result = await push("HEAD:refs/heads/master");
  assert.doesNotMatch(result.output, /nothing lands/);
});

// Which branch is protected can't be changed later, so a push that leaves the project's own default without checks says so.
const warned = /changed later/;
/** `origin/HEAD` in the clone names `branch`. */
const cloned = (work: string, branch: string, commit: string) => {
  git(work, "update-ref", `refs/remotes/origin/${branch}`, commit);
  git(work, "symbolic-ref", "refs/remotes/origin/HEAD", `refs/remotes/origin/${branch}`);
};
/** The project as one row of the table has it. */
const project = async (context: Context, { origin, cloneSays, has }: (typeof withCi)[number], first: string) => {
  const { dir, work, remote } = context;
  if (has) git(work, "branch", "-M", has);
  if (origin === "is this host") return void git(work, "remote", "add", "origin", remote);
  git(work, "remote", "add", "cloudflare", remote);
  if (origin === "can't be reached") git(work, "remote", "add", "origin", join(dir, "nowhere.git"));
  else if (origin === "asks for a password") {
    const server = createServer((_request, response) => { response.writeHead(401, { "www-authenticate": "Basic" }).end(); });
    await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
    server.unref();
    git(work, "remote", "add", "origin", `http://127.0.0.1:${(server.address() as AddressInfo).port}/x.git`);
  } else if (origin === "has nothing on develop yet") {
    addOrigin(context, "feature", first);
    git(join(dir, "origin.git"), "symbolic-ref", "HEAD", "refs/heads/develop");
  } else if (origin) addOrigin(context, origin.says, first);
  if (cloneSays === "a branch that is gone") git(work, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/gone");
  else if (cloneSays) cloned(work, cloneSays, first);
};
const says = ({ output }: { readonly output: string }) => ({ protects: output.match(protects)?.[2], ...(warned.test(output) ? { guess: true } : {}) });

for (const { pushes, ...expected } of withGit) test(`git push of ${pushes.join(", ")}: ${expected.protects} is protected`, async t => {
  const context = await setup();
  t.after(context.close);
  context.commit("first");
  git(context.work, "tag", "v1");
  assert.deepEqual(says(await context.push(...pushes.map(name => name === "a tag" ? "v1" : `HEAD:refs/heads/${name}`))), expected);
  await isProtected(context, expected.protects);
});
for (const row of withCi) {
  const { pushes, origin, cloneSays, has, ...expected } = row;
  test(`ci push of ${pushes}, ${[origin && `origin ${typeof origin === "string" ? origin : `says ${origin.says}`}`, cloneSays && `the clone says ${cloneSays}`, has && `beside ${has}`].filter(Boolean).join(", ")}: ${expected.protects} is protected`, async t => {
    const context = await setup(), { work, commit } = context;
    t.after(context.close);
    await project(context, row, commit("first"));
    if (pushes !== "main") { git(work, "checkout", "-q", "-b", pushes); commit("broken feature"); }
    const result = await ciPush(context);
    assert.deepEqual(says(result), expected, result.output);
    if (expected.guess && pushes === "main" && cloneSays) assert.ok(result.output.includes(`If your project's main branch is ${cloneSays}, as this clone says, push that one first`), result.output);
    if (typeof origin === "object" && origin.says.includes("@")) assert.match(result.output, /release@2 can't be protected: use letters, digits/);
    await isProtected(context, expected.protects);
  });
}

test("an existing repository that protects main tells a project on trunk that trunk isn't protected, on every ci push", async t => {
  const context = await setup(), { work, commit, push } = context;
  t.after(context.close);
  git(work, "remote", "add", "cloudflare", context.remote);
  const first = commit("first");
  assert.equal((await push("HEAD:refs/heads/main")).status, 0);
  addOrigin(context, "trunk", first);
  cloned(work, "trunk", first);
  git(work, "checkout", "-q", "-B", "trunk");
  for (const change of ["good", "broken change"]) {
    const red = commit(change), { output } = await ciPush(context);
    assert.equal(context.storageHead("refs/heads/trunk"), red);
    assert.match(output, /trunk isn't protected, so failing commits move it too: this repository's protected branch is main, and that can't be changed later/);
  }
  // Any other branch, and the protected one, say nothing of it.
  git(work, "checkout", "-q", "-b", "feature");
  commit("feature");
  assert.doesNotMatch((await ciPush(context)).output, warned);
  assert.doesNotMatch((await push("HEAD:refs/heads/main")).output, warned);
});

test("two first pushes at once: the one that comes second hears that its default branch isn't protected", async t => {
  const context = await setup(), { work, commit, push } = context;
  t.after(context.close);
  git(work, "remote", "add", "cloudflare", context.remote);
  const first = commit("first");
  addOrigin(context, "trunk", first);
  // As `git clone` leaves it: once main has landed, only the clone's own word tells the host that trunk is the default here.
  cloned(work, "trunk", first);
  git(work, "checkout", "-q", "-B", "trunk");
  const [mine] = await Promise.all([ciPush(context), push("HEAD:refs/heads/main")]);
  if (context.storageGit("symbolic-ref", "--short", "HEAD") === "trunk") return assert.match(mine.output, protects);
  assert.match(mine.output, /trunk isn't protected|nothing lands from trunk/);
});

// A header is Latin-1 where Git sends UTF-8.
for (const name of ["größe", "日本", "100%25"]) test(`${name} is named as it is, in a new repository and in one that exists`, async t => {
  const context = await setup(), { work, commit } = context;
  t.after(context.close);
  git(work, "remote", "add", "cloudflare", context.remote);
  const first = commit("first");
  addOrigin(context, name, first);
  cloned(work, name, first);
  git(work, "checkout", "-q", "-B", name);
  assert.ok((await ciPush(context)).output.includes(`${name} can't be protected`));
  assert.equal((await context.push("HEAD:refs/heads/main")).status, 0);
  commit("second");
  const { output } = await ciPush(context);
  assert.ok(output.includes(`${name} isn't protected`), output);
});
