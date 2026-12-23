// The branch a repository protects is its project's default one, whichever is pushed first, and no push changes it.
// A real `git` client, and real Git storage that answers like Artifacts (git-host.test-support.ts).
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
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

/** Nothing red lands on `name`, and nobody deletes it; good commits land. */
const isProtected = async ({ commit, push, storageHead }: Awaited<ReturnType<typeof setup>>, name: string) => {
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
const ciPush = ({ dir, work, port, run }: Awaited<ReturnType<typeof setup>>) =>
  run(work, [join(import.meta.dirname, "../../../packages/cli/src/effect-ci.ts"), "push", "--format=text"], { command: process.env.EFFECT_CI_CLI_NODE ?? process.execPath, env: {
    PATH: process.env.PATH!, HOME: dir, GIT_CONFIG_GLOBAL: join(dir, "gitconfig"), EFFECT_CI_NO_LOCAL: "1",
    EFFECT_CI_REMOTE_URL: `http://127.0.0.1:${port}`, EFFECT_CI_REMOTE_TOKEN: "push-token" } });

/** An `origin` whose default branch is `name`, on a server of its own. */
const addOrigin = ({ dir, work }: Awaited<ReturnType<typeof setup>>, name: string, commit: string) => {
  const origin = join(dir, "origin.git");
  git(work, "init", "--quiet", "--bare", "-b", name, origin);
  git(work, "push", "--quiet", origin, `${commit}:refs/heads/${name}`);
  git(work, "remote", "add", "origin", origin);
};

// A clone from before the project renamed master to main still says master, and may still have it.
for (const [stale, reachable] of [["master", true], ["master", false], ["gone", true], ["gone", false], ["old-feature", true]] as const)
  test(`ci push of main from a clone whose origin/HEAD is ${stale}${reachable ? "" : ", with origin unreachable"}: main is protected`, async t => {
    const context = await setup(), { work, commit } = context;
    t.after(context.close);
    git(work, "remote", "add", "cloudflare", context.remote);
    const first = commit("first");
    if (reachable) addOrigin(context, "main", first); else git(work, "remote", "add", "origin", join(context.dir, "nowhere.git"));
    if (stale !== "gone") git(work, "update-ref", `refs/remotes/origin/${stale}`, first);
    git(work, "symbolic-ref", "refs/remotes/origin/HEAD", `refs/remotes/origin/${stale}`);
    const result = await ciPush(context);
    assert.equal(result.status, 0, result.output);
    assert.deepEqual(result.output.match(protects)?.slice(1), ["app", "main"], result.output);
    assert.doesNotMatch(result.output, /not found|not serving/);
    commit("broken change");
    assert.notEqual((await ciPush(context)).status, 0);
    assert.equal(context.storageHead("refs/heads/main"), first);
    await isProtected(context, "main");
  });

test("ci push of a feature first, with origin unreachable: the push says its protected branch is a guess", async t => {
  const context = await setup(), { work, commit } = context;
  t.after(context.close);
  git(work, "remote", "add", "cloudflare", context.remote);
  const first = commit("first");
  git(work, "remote", "add", "origin", join(context.dir, "nowhere.git"));
  git(work, "update-ref", "refs/remotes/origin/master", first); git(work, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/master");
  git(work, "checkout", "-q", "-b", "feature");
  const result = await ciPush(context);
  assert.deepEqual(result.output.match(protects)?.slice(1), ["app", "master"], result.output);
  assert.match(result.output, /can't be changed later/);
});

for (const feature of ["good feature", "broken feature"]) {
  test(`git push of a ${feature} first: main is protected all the same`, async t => {
    const context = await setup();
    t.after(context.close);
    context.commit(feature);
    const result = await context.push("HEAD:refs/heads/feature");
    assert.deepEqual(result.output.match(protects)?.slice(1), ["app", "main"], result.output);
    assert.match(result.output, /can't be changed later\. If your project's main branch is another, such as master, push that one first, to a new repository name/);
    await isProtected(context, "main");
  });

  for (const [name, known] of [["main", "its own branch"], ["master", "its own branch"], ["master", "origin"], ["trunk", "origin"]] as const)
    test(`ci push of a ${feature} first, in a project on ${name}, known from ${known}: ${name} is protected`, async t => {
      const context = await setup(), { work, commit } = context;
      t.after(context.close);
      git(work, "remote", "add", "cloudflare", context.remote);
      const first = commit("first");
      if (known === "origin") {
        // As a clone has it; a local branch of another name says nothing.
        addOrigin(context, name, first);
      } else git(work, "branch", "-M", name);
      git(work, "checkout", "-q", "-b", "feature");
      commit(feature);
      const result = await ciPush(context);
      assert.deepEqual(result.output.match(protects)?.slice(1), ["app", name], result.output);
      assert.doesNotMatch(result.output, /changed later/, "it knew");
      assert.equal(context.storageGit("symbolic-ref", "--short", "HEAD"), name);
      await isProtected(context, name);
    });
}

test("two first pushes at once: main is protected, and so it stays", async t => {
  const context = await setup();
  t.after(context.close);
  context.commit("broken");
  const results = await Promise.all(["one", "main"].map(name => context.push(`HEAD:refs/heads/${name}`)));
  assert.equal(results.filter(({ output }) => protects.test(output)).length, 1, results.map(({ output }) => output).join("\n"));
  assert.equal(context.storageHead("refs/heads/main"), undefined);
  await isProtected(context, "main");
});

test("several branches in a first push: main is protected, else master, else main", async t => {
  for (const [names, expected] of [[["a", "main", "master"], "main"], [["a", "master"], "master"], [["b", "a"], "main"]] as const) {
    const { commit, push, storageGit, close } = await setup();
    t.after(close);
    commit("first");
    const result = await push(...names.map(name => `HEAD:refs/heads/${name}`));
    assert.equal(result.status, 0, result.output);
    assert.equal(storageGit("symbolic-ref", "--short", "HEAD"), expected);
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
  assert.match(result.output, /nothing lands from master: this repository's protected branch is main, which has no commit yet\. If master is what you deploy: git push <remote> master:main/);
  assert.equal(storageGit("symbolic-ref", "HEAD"), "refs/heads/main");
  assert.equal((await push("HEAD:refs/heads/main")).status, 0);
  assert.ok(storageHead("refs/heads/main"));
  commit("second");
  result = await push("HEAD:refs/heads/master");
  assert.doesNotMatch(result.output, /nothing lands/);
});

test("a first push of a tag, or of a branch no repository can have as its default, protects main", async t => {
  for (const refspec of ["v1", "HEAD:refs/heads/fix#12"]) {
    const context = await setup();
    t.after(context.close);
    context.commit("first");
    git(context.work, "tag", "v1");
    const result = await context.push(refspec);
    assert.equal(result.status, 0, result.output);
    assert.equal(result.output.match(protects)?.[2], "main");
    await isProtected(context, "main");
  }
});

// Which branch is protected can't be changed later, so a push that leaves the project's own default without checks says so.
const warned = /changed later/, nowhere = (dir: string) => join(dir, "nowhere.git");
/** `origin/HEAD` in the clone names `branch`. */
const cloned = (work: string, branch: string, commit: string) => {
  git(work, "update-ref", `refs/remotes/origin/${branch}`, commit);
  git(work, "symbolic-ref", "refs/remotes/origin/HEAD", `refs/remotes/origin/${branch}`);
};
const quietOrigins: Readonly<Record<string, (context: Awaited<ReturnType<typeof setup>>, first: string) => void | Promise<unknown>>> = {
  "is unreachable": ({ dir, work }) => { git(work, "remote", "add", "origin", nowhere(dir)); },
  "asks for a password": async ({ work }) => {
    const server = createServer((_request, response) => { response.writeHead(401, { "www-authenticate": "Basic" }).end(); });
    await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
    server.unref();
    git(work, "remote", "add", "origin", `http://127.0.0.1:${(server.address() as AddressInfo).port}/x.git`);
  },
  "has no commit on its default branch yet": ({ dir, work }, first) => {
    addOrigin({ dir, work } as Awaited<ReturnType<typeof setup>>, "feature", first);
    git(join(dir, "origin.git"), "symbolic-ref", "HEAD", "refs/heads/develop");
  },
};
for (const [origin, make] of Object.entries(quietOrigins)) for (const pushed of ["main", "feature"])
  test(`origin ${origin}, the clone says develop, and ci push brings ${pushed}: the push names the protected branch and develop`, async t => {
    const context = await setup(), { work, commit } = context;
    t.after(context.close);
    git(work, "remote", "add", "cloudflare", context.remote);
    const first = commit("first");
    await make(context, first);
    cloned(work, "develop", first);
    if (pushed !== "main") git(work, "checkout", "-q", "-b", pushed);
    const { output } = await ciPush(context);
    assert.equal(output.match(protects)?.[2], pushed === "main" ? "main" : "develop", output);
    assert.match(output, warned);
    if (pushed === "main") assert.match(output, /If your project's main branch is develop, as this clone says, push that one first, to a new repository name/);
  });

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

test("a default branch no repository can protect: the push says which one is, and why", async t => {
  const context = await setup(), { work, commit } = context;
  t.after(context.close);
  git(work, "remote", "add", "cloudflare", context.remote);
  addOrigin(context, "release@2", commit("first"));
  git(work, "checkout", "-q", "-b", "feature");
  const { output } = await ciPush(context);
  assert.equal(output.match(protects)?.[2], "main", output);
  assert.match(output, /that can't be changed later\. release@2 can't be protected: use letters, digits/);
});

test("the project's other home isn't called origin: main is a guess", async t => {
  const context = await setup(), { work, commit } = context;
  t.after(context.close);
  git(work, "remote", "add", "cloudflare", context.remote);
  addOrigin(context, "develop", commit("first"));
  git(work, "remote", "rename", "origin", "github");
  git(work, "checkout", "-q", "-b", "feature");
  const { output } = await ciPush(context);
  assert.equal(output.match(protects)?.[2], "main", output);
  assert.match(output, warned);
});

test("a project with no other home than the host pushes main: nothing to warn about", async t => {
  const context = await setup(), { work, commit } = context;
  t.after(context.close);
  git(work, "remote", "add", "origin", context.remote);
  commit("first");
  const { output } = await ciPush(context);
  assert.equal(output.match(protects)?.[2], "main", output);
  assert.doesNotMatch(output, warned);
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
