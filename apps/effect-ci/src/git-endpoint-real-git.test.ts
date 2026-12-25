// The Git endpoint with a real `git` client on one side and real Git storage
// (`git http-backend` that answers like live Artifacts: git-host.test-support.ts) on the other: what users and
// agents see from `git push`, clone and fetch.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { hostUpdated } from "@effect-ci/ci/internal";
import { artifactsRunId, landedRunId, queueRunId, type RunIndex } from "./artifacts-push.ts";
import { newImage } from "./image-build.ts";
import { imageRun } from "./image-build.test-support.ts";
import { git, setup } from "./git-host.test-support.ts";

test("real git: push to main through the host lands only green commits, with the reason on red", async t => {
  const { work, remote, commit, push, run, storageHead, started, left, close } = await setup();
  t.after(close);
  // First push: creates the repository and gates main from nothing.
  const first = commit("first");
  let result = await push("main");
  assert.equal(result.status, 0, result.output);
  assert.match(result.output, /remote: effect-ci: checking \w{7} on main \(nothing yet\)/);
  assert.match(result.output, /remote: effect-ci: ✓ main → \w{7}/);
  assert.equal(storageHead("refs/heads/main"), first);
  await Promise.all(left);
  assert.equal(storageHead(`refs/effect-ci/queue/main/${first}`), undefined, "the candidate ref is gone");

  // A red commit: git push fails with the host's reason and main stays put.
  const red = commit("broken change");
  result = await push("main");
  assert.notEqual(result.status, 0);
  assert.match(result.output, /! \[remote rejected\] main -> main \(checks failed/, result.output);
  assert.equal(storageHead("refs/heads/main"), first);

  // A branch push moves the branch at once and streams its run.
  git(work, "reset", "--quiet", "--hard", first);
  const feature = commit("feature work");
  result = await push("HEAD:refs/heads/feature");
  assert.equal(result.status, 0, result.output);
  assert.match(result.output, /remote: effect-ci: ✓ feature \w{7}: checks passed/);
  assert.equal(storageHead("refs/heads/feature"), feature);
  assert.ok(started.includes(artifactsRunId("app", feature)));

  // A red one moves it too, and the push says both last.
  const redFeature = commit("broken feature");
  result = await push("HEAD:refs/heads/feature");
  assert.equal(result.status, 0, result.output);
  assert.equal(storageHead("refs/heads/feature"), redFeature);
  assert.match(result.output.trimEnd().split("\n").slice(-5).join("\n"),
    /remote: effect-ci: ✗ feature \w{7}: checks failed *\nremote: effect-ci: feature is stored all the same: its checks run after the push/, result.output);

  // Clone and fetch through the host too.
  const clone = join(work, "..", "clone");
  assert.equal((await run(work, ["clone", "--quiet", remote, clone])).status, 0);
  assert.equal(git(clone, "rev-parse", "HEAD"), first);
  void red;
});

test("real git: Ctrl-C while a branch's checks print: the commit is stored, and its checks run to their end", async t => {
  const ended: string[] = [];
  // The branch's checks end only after git has: nothing here depends on how fast either is.
  let gitEnded = () => {};
  const untilGitEnded = new Promise<void>(resolve => { gitEnded = resolve; });
  const { remote, work, commit, push, run, storageHead, close } = await setup({ told: () => [{ eventId: 1, type: "step_completed", stepName: "lint", output: { stdout: "lint is running" } }],
    checks: async ({ params }) => { if (params.ref === "refs/heads/feature") await untilGitEnded; ended.push(params.revision); return true; } });
  t.after(() => { gitEnded(); return close(); });
  commit("first");
  assert.equal((await push("main")).status, 0);
  const feature = commit("feature work");
  let stopped = false;
  // Ctrl-C in a terminal reaches git and the git-remote-http it started: the whole group.
  const result = await run(work, ["push", remote, "HEAD:refs/heads/feature"], { timeout: 20_000, onOutput: (output, child) => {
    if (!stopped && output.includes("lint is running")) { stopped = true; process.kill(-child.pid!, "SIGINT"); }
  } });
  assert.ok(stopped, result.output);
  assert.doesNotMatch(result.output, /timed out/);
  assert.notEqual(result.status, 0);
  assert.ok(!ended.includes(feature), "its checks still ran");
  assert.equal(storageHead("refs/heads/feature"), feature);
  gitEnded();
  for (let tries = 0; tries < 50 && !ended.includes(feature); tries++) await new Promise(resolve => setTimeout(resolve, 100));
  assert.ok(ended.includes(feature));
});

test("real git: storage stays until the queue has done what it left for after a push's answer", async () => {
  const { commit, push, left, close } = await setup({ holdMs: 400 });
  commit("first");
  assert.equal((await push("main")).status, 0);
  assert.ok(left.length > 0, "its own ref of the landed commit");
  let done = false;
  void Promise.allSettled([...left]).then(() => { done = true; });
  await close();
  assert.ok(done);
});

test("real git: a deploy a newer commit replaced isn't shown as a failure: the push says by which, with its run", async t => {
  const { commit, push, outputs, close } = await setup();
  t.after(close);
  const older = commit("first"), newer = "b".repeat(40);
  outputs.set(landedRunId("app", "main", older), { nodes: [{ id: "deploy", status: "skipped", replacedBy: { commit: newer, run: "run-of-newer" } }] });
  const result = await push("main");
  assert.equal(result.status, 0, result.output);
  assert.match(result.output, /remote: effect-ci: ↷ \w{7} on main: replaced by bbbbbbb, which landed later: \S+\/runs\/run-of-newer/);
  assert.doesNotMatch(result.output, /✗/);
});

test("real git: a push whose deploy waits for an earlier commit's says which run it waits for, once", async t => {
  const { commit, push, waits, close } = await setup({ checks: async ({ id }) => { if (id.startsWith("artifacts-landed-")) await new Promise(resolve => setTimeout(resolve, 500)); return true; } });
  t.after(close);
  waits.set(landedRunId("app", "main", commit("first")), "deploy: waiting for its turn, after run earlier");
  const result = await push("main");
  assert.equal(result.status, 0, result.output);
  assert.equal(result.output.match(/remote: effect-ci: deploy: waiting for its turn, after run earlier/g)?.length, 1, result.output);
});

test("real git: ci setup asks the host for the project's image, doesn't wait for its build, and sends no source", async t => {
  const { dir, work, port, commit, push, run, storageHead, storageGit, storagePath, started, close } = await setup();
  t.after(close);
  const main = commit("first");
  const ask = () => run(work, ["--input-type=module", "-e", `import { buildProjectImage } from ${JSON.stringify(new URL("../../../packages/cli/src/push.ts", import.meta.url).href)};
    await buildProjectImage(process.cwd() + "/", "http://127.0.0.1:${port}", console.log);`],
    { command: process.execPath, env: { ...process.env, HOME: dir, GIT_CONFIG_GLOBAL: join(dir, "gitconfig") }, timeout: 60_000 });
  git(work, "remote", "add", "origin", `http://127.0.0.1:${port}/git/app.git`);
  // Nothing landed: no build, no run, and nothing of the project on the host.
  const early = await ask();
  assert.equal(early.status, 0, early.output);
  assert.match(early.output, /nothing has landed yet/);
  assert.deepEqual(started, []);
  assert.ok(!existsSync(storagePath), "no repository yet: the first push makes it, with its own branch as the protected one");

  assert.equal((await push("main")).status, 0);
  const runs = started.length;
  const unlanded = commit("broken, and not pushed");
  const result = await ask();
  assert.equal(result.status, 0, result.output);
  assert.match(result.output, /building the project's image/);
  assert.doesNotMatch(result.output, /build passed|is ready/);
  assert.deepEqual(started.slice(runs), [`dependencies-${main}`], "one run, the build, of main's commit");
  assert.equal(storageHead("refs/heads/main"), main);
  assert.equal(storageHead(`${unlanded}^{commit}`), undefined);
  assert.doesNotMatch(storageGit("for-each-ref"), /setup/);
});

test("real git: a ref that asked for an image is gone, even when the image could not be started", async t => {
  const { work, remote, commit, push, run, storageGit, close } = await setup();
  t.after(close);
  const main = commit("first");
  assert.equal((await push("main")).status, 0);
  // Three ask at once: the build's run exists already for two of them, so those fail.
  const asked = await run(work, ["push", remote, ...["a", "b/c", "d"].map(name => `${main}:refs/effect-ci/setup/${name}`)]);
  assert.match(asked.output, /the project's image was not built, so checks install/);
  assert.doesNotMatch(storageGit("for-each-ref"), /setup/);
});

test("real git: agents push to main at once; each waits its turn and lands, rebased by the host; a broken one and a conflict are refused", async t => {
  const { work, remote, commit, push, run, storageHead, storageGit, started, close } = await setup();
  t.after(close);
  commit("first");
  assert.equal((await push("main")).status, 0);
  // Every agent clones main as it is now and commits its own change.
  const agents = await Promise.all(["one", "two", "broken", "three", "conflict-a", "conflict-b", "four"].map(async name => {
    const dir = join(work, "..", `agent-${name}`);
    assert.equal((await run(work, ["clone", "--quiet", remote, dir])).status, 0);
    for (const [key, value] of [["user.name", name], ["user.email", `${name}@example.invalid`], ["commit.gpgsign", "false"]]) git(dir, "config", key!, value!);
    const path = name.startsWith("conflict") ? "file.txt" : `${name}.txt`;
    writeFileSync(join(dir, path), name === "broken" ? "broken\n" : `${name}\n`);
    git(dir, "add", ".");
    git(dir, "commit", "--quiet", "-m", `agent ${name}`);
    return { name, dir, sha: git(dir, "rev-parse", "HEAD") };
  }));
  const results = await Promise.all(agents.map(async agent => ({ ...agent, ...await run(agent.dir, ["push", "origin", "main"]) })));
  const by = (name: string) => results.find(result => result.name === name)!;
  for (const name of ["one", "two", "three", "four"]) assert.equal(by(name).status, 0, `${name}: ${by(name).output}`);
  assert.match(by("broken").output, /! \[remote rejected\] main -> main \(checks failed/, by("broken").output);
  // Both edited file.txt: whichever queued first lands, the other hears why it cannot.
  const [won, lost] = by("conflict-a").status === 0 ? [by("conflict-a"), by("conflict-b")] : [by("conflict-b"), by("conflict-a")];
  assert.equal(won.status, 0, won.output);
  assert.match(lost.output, /! \[remote rejected\] main -> main \(conflicts with main \(\w{7}\) in file\.txt; fetch, rebase and push again\)/, lost.output);
  // main: every green change once, in a line, no broken one.
  const head = storageHead("refs/heads/main")!;
  const subjects = storageGit("log", "--first-parent", "--format=%s", head).split("\n");
  assert.deepEqual([...subjects].sort(), [`agent ${won.name}`, "agent four", "agent one", "agent three", "agent two", "first"].sort());
  assert.equal(subjects.at(-1), "first");
  // A pusher whose commit was rebased hears the sha that landed, and a fetch brings it.
  const rebased = results.find(result => result.status === 0 && result.output.includes("landed as"))!;
  const landed = rebased.output.match(/landed as ([a-f0-9]{40})/)![1]!;
  assert.equal((await run(rebased.dir, ["fetch", "--quiet", "origin"])).status, 0);
  assert.equal(git(rebased.dir, "merge-base", "--is-ancestor", landed, "origin/main"), "");
  assert.ok(started.includes(queueRunId("app", "main", landed)), "the landed commit had its own MergeQueue run");
});

test("real git: a push the host can't put on main, as Artifacts lacks one of its folders, is refused and says so; the others land; pushed again, it lands", async t => {
  let checked: Promise<void> = Promise.resolve();
  const { work, remote, environment, commit, push, run, storageHead, storageGit, started, close } = await setup({ checks: async () => { await checked; return true; } });
  t.after(close);
  for (const name of ["a", "b"]) { mkdirSync(join(work, "tests"), { recursive: true }); writeFileSync(join(work, `tests/${name}.txt`), `${name}\n`); }
  commit("first");
  assert.equal((await push("main")).status, 0);
  const agent = async (name: string, path: string) => {
    const dir = join(work, "..", `agent-${name}`);
    assert.equal((await run(work, ["clone", "--quiet", remote, dir])).status, 0);
    for (const [key, value] of [["user.name", name], ["user.email", `${name}@example.invalid`], ["commit.gpgsign", "false"]]) git(dir, "config", key!, value!);
    writeFileSync(join(dir, path), `${name}\n`);
    git(dir, "add", "."); git(dir, "commit", "--quiet", "-m", `agent ${name}`);
    return dir;
  };
  const [unlucky, other] = [await agent("unlucky", "tests/a.txt"), await agent("other", "other.txt")];
  writeFileSync(join(work, "tests/new.txt"), "new\n");
  const lost = git(unlucky, "rev-parse", "HEAD:tests"), get = environment.ARTIFACTS.get.bind(environment.ARTIFACTS);
  Object.assign(environment.ARTIFACTS, { get: async (name: string) => {
    const artifacts = await get(name), readTree = artifacts.readTree.bind(artifacts);
    return { ...artifacts, readTree: async (hash: string) => hash === lost ? null : readTree(hash) };
  } });
  // Its checks are still running when the other two queue up behind it.
  let done!: () => void;
  checked = new Promise(resolve => { done = resolve; });
  const id = queueRunId("app", "main", commit("main moved")), first = push("main");
  while (!started.includes(id)) await new Promise(resolve => setTimeout(resolve, 20));
  const behind = run(other, ["push", "origin", "main"]), refused = await run(unlucky, ["push", "origin", "main"]);
  done();
  assert.equal((await first).status, 0);
  const landed = await behind;
  assert.match(refused.output, /! \[remote rejected\] main -> main \(can't land: the host couldn't read main's files \(tests\/\); fetch, rebase and push again\)/, refused.output);
  assert.equal(landed.status, 0, landed.output);
  const files = () => storageGit("ls-tree", "-r", "--name-only", storageHead("refs/heads/main")!).split("\n");
  assert.deepEqual(files(), ["file.txt", "other.txt", "tests/a.txt", "tests/b.txt", "tests/new.txt"]);
  Object.assign(environment.ARTIFACTS, { get });
  assert.equal((await run(unlucky, ["pull", "--quiet", "--rebase", "origin", "main"])).status, 0);
  const again = await run(unlucky, ["push", "origin", "main"]);
  assert.equal(again.status, 0, again.output);
  assert.deepEqual(files(), ["file.txt", "other.txt", "tests/a.txt", "tests/b.txt", "tests/new.txt"]);
  assert.equal(storageGit("show", `${storageHead("refs/heads/main")!}:tests/a.txt`), "unlucky");
});

test("real git: two commits pushed seconds apart land once each, as the commits that were pushed", async t => {
  const { work, remote, commit, push, run, storageHead, storageGit, close } = await setup();
  t.after(close);
  commit("first");
  assert.equal((await push("main")).status, 0);
  const second = join(work, "..", "second"), x = commit("x");
  assert.equal((await run(work, ["clone", "--quiet", work, second])).status, 0);
  for (const [key, value] of [["user.name", "agent"], ["user.email", "agent@example.invalid"], ["commit.gpgsign", "false"]]) git(second, "config", key!, value!);
  git(second, "remote", "set-url", "origin", remote);
  writeFileSync(join(second, "y.txt"), "y\n");
  git(second, "add", "."); git(second, "commit", "--quiet", "-m", "y");
  const y = git(second, "rev-parse", "HEAD");
  // Both read main before either lands.
  const results = await Promise.all([run(work, ["push", remote, "main"]), run(second, ["push", "origin", "main"])]);
  for (const result of results) assert.equal(result.status, 0, result.output);
  assert.equal(storageHead("refs/heads/main"), y);
  assert.deepEqual(storageGit("log", "--format=%H", "-2", y).split("\n"), [y, x]);
});

test("real git, in a terminal: a run that waits for approval says where to answer it, and the push follows it to the end", async t => {
  const { work, port, commit, run, decisions, close } = await setup();
  t.after(close);
  commit("first");
  assert.equal((await run(work, ["push", `http://127.0.0.1:${port}/git/app.git`, "main"])).status, 0);
  commit("ship it");
  const answer = /remote: effect-ci:   Run: (\S+)\s*\n/;
  let asked = false;
  const result = await run(work, ["push", "--progress", `http://127.0.0.1:${port}/git/app.git`, "HEAD:refs/heads/release"], {
    onOutput: output => {
      const url = output.match(answer)?.[1]?.concat("/approvals/deploy-request");
      if (!url || asked) return;
      asked = true;
      void fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ decision: "approved" }) });
    },
  });
  assert.equal(result.status, 0, result.output);
  assert.match(result.output, /remote: effect-ci: ⏸ Approval requested: Ship it\?\s*\nremote: effect-ci:   Lint and build passed\.\s*\nremote: effect-ci:   Run: http:\/\/127\.0\.0\.1:\d+\/runs\/\S+\s*\nremote: effect-ci:   🤖 A person decides: ask them/, result.output);
  assert.match(result.output, answersIt, "an agent can pass on a person's yes");
  assert.match(result.output, /remote: effect-ci: ✓ release \w{7}: checks passed/, result.output);
  assert.deepEqual(decisions.map(({ body }) => body), [{ decision: "approved" }]);
  assert.doesNotMatch(result.output, /::effect-ci-push-approval::/, "that line is for `ci push`");
});

for (const tail of [20, 5]) test(`real git: an agent that pushes through \`tail -${tail}\` reads what to ask, and one command that passes on the answer and shows the end`, async t => {
  const context = await setup();
  const { work, port, remote, commit, run, storageGit, decisions, close } = context;
  t.after(close);
  git(work, "remote", "add", "origin", remote);
  const sh = (command: string, onOutput?: (output: string) => void) => run(work, ["-o", "pipefail", "-c", command], { command: "bash", ...(onOutput ? { onOutput } : {}) });
  const decide = (id: string, decision: string) => fetch(`http://127.0.0.1:${port}/runs/${id}/approvals/deploy-request`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ decision }) });
  commit("first");
  assert.equal((await sh("git push origin main")).status, 0);
  const { bin, env } = cli(context);
  // What `npm i -g effect-ci` puts on the PATH.
  writeFileSync(join(context.dir, "ci"), `#!/bin/sh\nexec "${cliNode}" "${bin}" "$@"\n`, { mode: 0o755 });
  for (const decision of ["approved", "rejected"]) {
    const sha = commit(`ship it, ${decision}`);
    // This host's queue asks too, and main moves only once that is answered.
    setTimeout(() => void decide(queueRunId("app", "main", sha), "approved"), 500);
    const pushed = await sh(`git push origin main 2>&1 | tail -${tail}`);
    assert.equal(pushed.status, 0, pushed.output);
    const said = pushed.output.replace(/ +$/gm, ""), short = sha.slice(0, 7), id = landedRunId("app", "main", sha);
    assert.match(said, new RegExp(`remote: effect-ci: 🤖 ${short} is on main\\. Its run waits up to 7 days for a person: ask them "Ship it\\?", and don't answer for them\\.
remote: effect-ci:    Only after their yes: ci approve ${short}\\.[0-9a-f]{6}   \\(their no: ci reject ${short}\\.[0-9a-f]{6}\\)
To .*
.* main -> main`));
    assert.equal(/⏸ Approval requested: Ship it\?\n.*Lint and build passed\./.test(said), tail === 20, said);
    decisions.length = 0;
    // The last one: the merge queue's question, answered by now, came first.
    const command = [...said.matchAll(decision === "approved" ? /yes: (ci approve \S+)/g : /no: (ci reject [^\s)]+)/g)].at(-1)![1];
    const answer = () => run(work, ["-c", `${command} 2>&1`], { command: "bash", env: { ...env, AI_AGENT: "", PATH: `${context.dir}:${env.PATH}` } });
    const end = await answer();
    assert.match(end.output, new RegExp(`^${decision === "approved" ? "Approved" : "Rejected"}: Ship it\\? for ${short} on main\n`));
    assert.deepEqual(decisions, [{ path: `/runs/${id}/approvals/deploy-request`, authorization: "Bearer push-token", body: { decision } }]);
    assert.equal(end.status, decision === "approved" ? 0 : 1, end.output);
    assert.match(end.output, decision === "approved" ? new RegExp(`✓ ${short} on main: checks passed`) : new RegExp(`✗ ${short} on main: checks failed`));
    assert.doesNotMatch(end.output, /ask them/);
    // Answered before: it sends nothing, says so, and shows the same end.
    const again = await answer();
    assert.equal(again.status, end.status, again.output);
    assert.match(again.output, new RegExp(`^Ship it\\? for ${short} on main was answered before: nothing sent\n`));
    assert.equal(decisions.length, 1);
    assert.doesNotMatch(storageGit("for-each-ref"), /follow/, "nothing is stored");
  }
  const unknown = await run(work, ["push", remote, `HEAD:refs/effect-ci/follow/main/${"a".repeat(40)}`]);
  assert.equal(unknown.status, 1);
  assert.match(unknown.output, /no run of that commit on that branch/);
});
test("real git: following a run that has just ended says what each step did, however late its events come", async t => {
  const end = (check: string, more: object) => ({ type: "step_completed", stepName: `check:"${check}"-1`, output: { check, dependencies: "ready", ...more } });
  // Later than the host waits on a quiet run that still goes (20 ms here).
  const { work, remote, commit, run, close } = await setup({ eventsAfter: 50, told: () => [end("test", { result: "passed" }), end("thanks", { result: "failed", rejected: "rejected by Sam" })] });
  t.after(close);
  const sha = commit("broken");
  await run(work, ["push", remote, "HEAD:refs/heads/topic"]);
  const { status, output } = await run(work, ["push", remote, `HEAD:refs/effect-ci/follow/topic/${sha}`]);
  assert.equal(status, 1, output);
  assert.match(output, /✓ test: ran, dependencies ready\s*\nremote: effect-ci: × thanks: rejected by Sam\s*\nremote: effect-ci: ✗ \w{7} on topic: checks failed: thanks/, output);
});
/** The command that answers the run, once in the output. */
const answersIt = /^(?![^]*ci approve[^]*ci approve)[^]* ci approve \w{7}\.[0-9a-f]{6} --branch release   \(their no: ci reject \w{7}\.[0-9a-f]{6} --branch release\)\s*\n/;

/** `effect-ci push` from this checkout's CLI, signed in to the host with an API token. */
// The Node.js that runs the CLI: the host stays on this one (Node.js 24, as workerd), the CLI may be older (examples.yml).
const cliNode = process.env.EFFECT_CI_CLI_NODE ?? process.execPath;
const cli = (setup: { dir: string; port: number }) => ({
  bin: join(import.meta.dirname, "../../../packages/cli/src/effect-ci.ts"),
  env: { PATH: process.env.PATH!, HOME: setup.dir, GIT_CONFIG_GLOBAL: join(setup.dir, "gitconfig"), EFFECT_CI_NO_LOCAL: "1",
    EFFECT_CI_REMOTE_URL: `http://127.0.0.1:${setup.port}`, EFFECT_CI_REMOTE_TOKEN: "push-token" },
});
const python = spawnSync("python3", ["--version"]).status === 0;

test("effect-ci push in a terminal: asks, answers y with the push's sign-in, and follows the run to the end", { skip: !python && "needs python3 for a terminal" }, async t => {
  const context = await setup();
  const { work, port, commit, run, decisions, close } = context;
  t.after(close);
  commit("first");
  assert.equal((await run(work, ["push", `http://127.0.0.1:${port}/git/app.git`, "main"])).status, 0);
  git(work, "remote", "add", "cloudflare", `http://127.0.0.1:${port}/git/app.git`);
  git(work, "switch", "--quiet", "-c", "release");
  commit("ship it");
  const { bin, env } = cli(context);
  let answered = false;
  // A pseudo-terminal: the prompt shows only to a person at one.
  const result = await run(work, ["-c", "import os, pty, sys; sys.exit(os.waitstatus_to_exitcode(pty.spawn(sys.argv[1:])))",
    cliNode, bin, "push", "--format=text"], { command: "python3", env, onOutput: (output, child) => {
    if (answered || !output.includes("[y/n, Enter to answer later]")) return;
    answered = true;
    child.stdin.write("y\n");
  } });
  // What the person saw, without the terminal's cursor moves.
  const shown = result.output.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "").replace(/\r/g, "");
  assert.equal(result.status, 0, shown);
  assert.match(shown, /remote: effect-ci: ⏸ Approval requested: Ship it\?\s*\nremote: effect-ci: {3}Lint and build passed\.\s*\nremote: effect-ci: {3}Run: \S+\s*\nApprove\? \[y\/n, Enter to answer later\] y\n {2}Approved\.\n/, shown);
  assert.match(shown, /Approved\.\nremote: effect-ci: ✓ deploy: ran\s*\nremote: effect-ci: ✓ release \w{7}: checks passed/, shown);
  assert.doesNotMatch(shown, /::effect-ci-push-approval::/, "the machine line is the CLI's, not the person's");
  assert.doesNotMatch(shown, /ci approve/, "a person at a terminal is asked there");
  assert.deepEqual(decisions, [{ path: decisions[0]?.path, authorization: "Bearer push-token", body: { decision: "approved" } }]);
  assert.match(decisions[0]!.path, /^\/runs\/artifacts-app-[\w-]+\/approvals\/deploy-request$/);
});

test("effect-ci push in a terminal: an answer from elsewhere closes its prompt and says who gave it, and the next question is asked", { skip: !python && "needs python3 for a terminal", timeout: 60_000 }, async t => {
  const context = await setup({ questions: () => [["deploy", "Ship it?"], ["announce", "Tell them?"]] });
  const { work, port, commit, run, decisions, close } = context;
  t.after(close);
  commit("first");
  assert.equal((await run(work, ["push", `http://127.0.0.1:${port}/git/app.git`, "main"])).status, 0);
  git(work, "remote", "add", "cloudflare", `http://127.0.0.1:${port}/git/app.git`);
  git(work, "switch", "--quiet", "-c", "release");
  const { bin, env } = cli(context);
  for (const decision of ["approved", "rejected"]) {
    decisions.length = 0;
    commit(`ship it: ${decision}`);
    let elsewhere = false, late = false, here = false;
    const result = await run(work, ["-c", "import os, pty, sys; sys.exit(os.waitstatus_to_exitcode(pty.spawn(sys.argv[1:])))",
      cliNode, bin, "push", "--format=text"], { command: "python3", env, onOutput: (output, child) => {
      const prompts = output.split("[y/n, Enter to answer later]").length - 1, url = output.match(/Run: (\S+)/)?.[1];
      // Both questions are out before the first one is answered.
      if (prompts === 1 && !elsewhere && url) {
        elsewhere = true;
        setTimeout(() => void fetch(`${url}/approvals/deploy-request`, { method: "POST", body: JSON.stringify({ decision }) }), 500);
      }
      // A yes to the first question, just after its prompt closed: it never answers the second one.
      if (!late && output.includes("Approved by ada")) { late = true; setTimeout(() => child.stdin.write("y\n"), 150); }
      if (prompts === 2 && !here) { here = true; setTimeout(() => { assert.equal(decisions.length, 1); child.stdin.write("n\n"); }, 500); }
    } });
    const shown = result.output.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "").replace(/\r/g, "");
    assert.equal(result.status, 1, shown);
    assert.doesNotMatch(shown, /::effect-ci-push/, shown);
    if (decision === "approved") {
      assert.match(shown, /Approve\? \[y\/n, Enter to answer later\] \nremote: effect-ci: Approved by ada@example\.com: Ship it\?\n⏸ Approval requested: Tell them\?\n[^]*Approve\? \[y\/n, Enter to answer later\] n\n/, shown);
      // This terminal's own answer is said once.
      assert.equal(shown.match(/ {2}Rejected\.\n/g)?.length, 1, shown);
      assert.doesNotMatch(shown, /(?:Approved|rejected) by \S+ Tell them/, shown);
      assert.deepEqual(decisions.map(({ path }) => path.split("/").at(-1)), ["deploy-request", "announce1-request"]);
      assert.deepEqual(decisions.map(({ body }) => body), [{ decision: "approved" }, { decision: "rejected" }]);
    } else {
      assert.doesNotMatch(shown, /Tell them/, "the run ended, so nobody can answer it any more");
      assert.match(shown, /Enter to answer later\] \nremote: effect-ci: [^]*✗ release \w{7}: checks failed/, shown);
      assert.doesNotMatch(shown, /Approved by/, shown);
    }
  }
});

test("effect-ci merge in a terminal: every run's approval gets its own prompt, main's own run last", { skip: !python && "needs python3 for a terminal", timeout: 90_000 }, async t => {
  const context = await setup();
  const { work, port, commit, run, decisions, storageHead, storageGit, close } = context;
  t.after(close);
  commit("first");
  assert.equal((await run(work, ["push", `http://127.0.0.1:${port}/git/app.git`, "main"])).status, 0);
  git(work, "remote", "add", "cloudflare", `http://127.0.0.1:${port}/git/app.git`);
  git(work, "switch", "--quiet", "-c", "retitle");
  // Three runs ask "Ship it?" with the same request id, as on a host (`hosted-ci:deploy:deploy`):
  // the branch's own, main's queue run, and main's own run once it landed.
  commit("ship it");
  const { bin, env } = cli(context);
  let answered = 0;
  const merged = await run(work, ["-c", "import os, pty, sys; sys.exit(os.waitstatus_to_exitcode(pty.spawn(sys.argv[1:])))",
    cliNode, bin, "merge", "--format=text"], { command: "python3", env, timeout: 40_000, onOutput: (output, child) => {
    const prompts = output.split("[y/n, Enter to answer later]").length - 1;
    for (; answered < prompts; answered++) child.stdin.write("y\n");
  } });
  const shown = merged.output.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "").replace(/\r/g, "");
  assert.equal(merged.status, 0, shown);
  const runs = decisions.map(({ path }) => path.split("/")[2]!);
  assert.equal(new Set(runs).size, 3, shown);
  assert.match(runs.at(-1)!, /^artifacts-landed-app-/, "main's own run asks last, after it landed");
  assert.deepEqual(decisions.map(({ body }) => body), Array(3).fill({ decision: "approved" }));
  assert.equal(shown.split("  Approved.").length - 1, 3, shown);
  // A request that waited behind another prompt is named again at its own, with its run.
  for (const [prompt] of shown.matchAll(/[^\n]*\n[^\n]*\nApprove\?/g)) assert.match(prompt, /Run: /, shown);
  assert.equal(storageGit("log", "-1", "--format=%s", storageHead("refs/heads/main")!), "retitle");
});

test("effect-ci push in a terminal, answered elsewhere: the question goes away when the run ends", { skip: !python && "needs python3 for a terminal" }, async t => {
  const context = await setup();
  const { work, port, commit, run, decisions, close } = context;
  t.after(close);
  commit("first");
  assert.equal((await run(work, ["push", `http://127.0.0.1:${port}/git/app.git`, "main"])).status, 0);
  git(work, "remote", "add", "cloudflare", `http://127.0.0.1:${port}/git/app.git`);
  git(work, "switch", "--quiet", "-c", "release");
  commit("ship it");
  const { bin, env } = cli(context);
  let asked = false;
  const result = await run(work, ["-c", "import os, pty, sys; sys.exit(os.waitstatus_to_exitcode(pty.spawn(sys.argv[1:])))",
    cliNode, bin, "push", "--format=text"], { command: "python3", env, onOutput: output => {
    const url = output.match(/  Run: (\S+)/)?.[1]?.concat("/approvals/deploy-request");
    if (asked || !url || !output.includes("[y/n, Enter to answer later]")) return;
    asked = true;
    void fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ decision: "approved" }) });
  } });
  const shown = result.output.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "").replace(/\r/g, "");
  assert.equal(result.status, 0, shown);
  assert.match(shown, /\[y\/n, Enter to answer later\] \n?remote: effect-ci: Approved by ada@example\.com: Ship it\?\nremote: effect-ci: ✓ deploy: ran\s*\nremote: effect-ci: ✓ release \w{7}: checks passed/, shown);
  assert.deepEqual(decisions.map(({ authorization }) => authorization), [undefined], "only the other answer was sent");
});

test("effect-ci push without a terminal ends once its run only waits for a person, and says how to go on after everything else; in GitHub Actions it follows the run", async t => {
  for (const mode of ["text", "json", "actions", "red"]) {
    // "red": another check of the run failed before the question.
    const context = await setup({ calls: true, ...(mode === "red" ? { told: id => id.startsWith("artifacts-app-") ? [{ eventId: 1, type: "step_completed", timestamp: Date.now(), stepName: `check:"test"-1`, output: { check: "test", result: "failed" } }] : [] } : {}) });
    const { work, port, commit, run, close } = context;
    t.after(close);
    commit("first");
    assert.equal((await run(work, ["push", `http://127.0.0.1:${port}/git/app.git`, "main"])).status, 0);
    git(work, "remote", "add", "cloudflare", `http://127.0.0.1:${port}/git/app.git`);
    git(work, "switch", "--quiet", "-c", "release");
    const sha = commit("ship it"), short = sha.slice(0, 7);
    const { bin, env } = cli(context);
    const reject = (id: string) => fetch(`http://127.0.0.1:${port}/runs/${id}/approvals/deploy-request`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ decision: "rejected" }) });
    if (mode === "actions") {
      let asked = false;
      const result = await run(work, [bin, "push", "--format=text"], { command: cliNode, env: { ...env, GITHUB_ACTIONS: "true" }, onOutput: output => {
        const id = output.includes("ci approve") && output.match(/Run: \S+\/runs\/(\S+)/)?.[1];
        if (!id || asked) return;
        asked = true;
        void reject(id);
      } });
      assert.equal(result.status, 1, result.output);
      assert.match(result.output, answersIt, result.output);
      assert.match(result.output, /✗ release \w{7}: checks failed/);
      continue;
    }
    const text = mode !== "json", red = mode === "red";
    const result = await run(work, ["-o", "pipefail", "-c", `"${cliNode}" "${bin}" push --format=${text ? "text" : "json"} 2>&1 | tail -${text ? 25 : 1000}`], { command: "bash", env });
    assert.equal(result.status, red ? 1 : 0, result.output);
    if (red) {
      // Said once by the host, then as the command's own error.
      assert.match(result.output, new RegExp(`remote: effect-ci: ✗ release ${short}: checks failed: test *\nremote: effect-ci: release is stored all the same: its checks run after the push`));
      assert.equal(result.output.split("checks failed: test").length - 1, 2, result.output);
    }
    assert.doesNotMatch(result.output, /::effect-ci-push-approval::|Keep this push running/);
    const json = mode === "json" ? JSON.parse(result.output.slice(result.output.indexOf("{"))) as { ok: boolean; last: string[]; approvals: Array<{ stepId: string; title: string }> } : undefined;
    if (json) assert.deepEqual([json.ok, json.approvals.map(({ stepId, title }) => ({ stepId, title }))], [true, [{ stepId: "deploy", title: "Ship it?" }]]);
    else assert.match(result.output, /^⏸ deploy waits for an answer · /m);
    const [asks, yes] = (json?.last ?? result.output.trimEnd().split("\n")).slice(-2);
    assert.match(asks!, new RegExp(`^🤖 ${short} is on release\\. .* ask them "Ship it\\?"`), result.output);
    const no = yes!.match(new RegExp(`^   Only after their yes: ci approve ${short}\\.[0-9a-f]{6} --branch release   \\(their no: ci (reject ${short}\\.[0-9a-f]{6} --branch release)\\)$`))?.[1] ?? assert.fail(result.output);
    const end = await run(work, [bin, ...no.split(" "), "--format=text"], { command: cliNode, env });
    assert.match(end.output, new RegExp(`Rejected: Ship it\\? for ${short} on release\n`));
    assert.equal(end.status, 1, end.output);
    assert.match(end.output, new RegExp(`✗ ${short} on release: checks failed`));
  }
});

/** The commands a push printed for a yes, in order. */
const yeses = (output: string) => [...output.matchAll(/yes(?: to "[^"]*")?: (ci approve \S+(?: --branch \S+)?) /g)].map(match => match[1]!.split(" ").slice(1));

test("ci approve answers the one question its push printed it for: with two waiting, with one title twice, and never the one that came later", async t => {
  // One step asks the same twice, as a loop over regions does.
  for (const questions of [[["deploy", "Ship it?"], ["announce", "Tell them?"]], [["deploy", "Deploy this region?"], ["deploy", "Deploy this region?"]]] as const) {
    const context = await setup({ calls: true, questions: () => questions });
    const { work, port, commit, run, decisions, close } = context;
    t.after(close);
    git(work, "remote", "add", "cloudflare", `http://127.0.0.1:${port}/git/app.git`);
    commit("first");
    assert.equal((await run(work, ["push", "cloudflare", "main"])).status, 0);
    git(work, "switch", "--quiet", "-c", "release");
    const short = commit("ship it").slice(0, 7), { bin, env } = cli(context);
    const pushed = await run(work, ["push", "cloudflare", "release"]);
    const ci = (...args: string[]) => run(work, [bin, ...args], { command: cliNode, env });
    // HEAD, and the branch that is checked out, as main has no run of it.
    const both = await ci("approve", "--format=text");
    assert.equal(both.status, 1, both.output);
    const [first, second] = [...both.output.matchAll(/ {2}ci (approve .*)/g)].map(match => match[1]!.split(" "));
    assert.notDeepEqual(first, second, both.output);
    // A step's last question is what its push names: a step asks one at a time.
    assert.deepEqual(yeses(pushed.output), questions[0][0] === questions[1][0] ? [second] : [first, second], pushed.output);
    assert.ok(both.output.includes(`Nothing was answered: say which question. It waits on:\n  ${questions[0][1]}  ci ${first!.join(" ")}\n  ${questions[1][1]}  ci ${second!.join(" ")}\n`), both.output);
    // The first one is answered elsewhere: a yes that was meant for it must not answer the other.
    const runUrl = pushed.output.match(/Run: (\S+)/)![1];
    assert.deepEqual(decisions, []);
    await fetch(`${runUrl}/approvals/deploy-request`, { method: "POST", body: JSON.stringify({ decision: "approved" }) });
    const late = await ci(...first!, "--format=json");
    assert.equal(late.status, 1, late.output);
    const { error } = JSON.parse(late.output) as { error: { message: string; details: { waiting: Array<{ command: string }> } } };
    assert.match(error.message, /was answered before\. It waits on:/);
    assert.deepEqual(error.details.waiting.map(({ command }) => command), [`ci ${second!.join(" ")}`]);
    assert.equal(decisions.length, 1);
    const end = await ci(...second!, "--format=json");
    assert.equal(end.status, 0, end.output);
    const json = JSON.parse(end.output.slice(end.output.indexOf("{"))) as { ok: boolean; answered: object; verdict: string; steps: Array<{ id: string; status: string }> };
    assert.deepEqual([json.ok, json.answered, json.verdict], [true, { decision: "approved", title: questions[1][1], stepId: questions[1][0] }, `✓ ${short} on release: checks passed`]);
    assert.deepEqual(json.steps.map(({ id, status }) => [id, status]), [...new Set(questions.map(([step]) => step))].map(step => [step, "ran"]));
    assert.match(JSON.stringify(decisions[1]), new RegExp(`/${questions[1][0]}1-request"`));
    const none = await ci("approve", "main", "--format=text");
    assert.equal(none.status, 0, none.output);
    assert.match(none.output, /^Nothing waits for an answer for \w{7} on main: nothing sent/);
    commit("never pushed");
    const unknown = await ci("reject", "--format=text");
    assert.equal(unknown.status, 1, unknown.output);
    assert.match(unknown.output, /has no run on main or release/);
  }
});

test("ci approve says when the host was updated since the question, and where to run again", async t => {
  const context = await setup({ calls: true, takesNone: hostUpdated }), { work, port, commit, run, decisions, close } = context;
  t.after(close);
  git(work, "remote", "add", "cloudflare", `http://127.0.0.1:${port}/git/app.git`);
  commit("first");
  assert.equal((await run(work, ["push", "cloudflare", "main"])).status, 0);
  git(work, "switch", "--quiet", "-c", "release");
  const short = commit("ship it").slice(0, 7), { bin, env } = cli(context), pushed = await run(work, ["push", "cloudflare", "release"]);
  const answered = await run(work, [bin, ...yeses(pushed.output)[0]!, "--format=text"], { command: cliNode, env });
  assert.equal(answered.status, 1, answered.output);
  assert.ok(answered.output.includes(`Nothing was answered: Ship it? for ${short} on release. The host was updated since this was asked. Run again to be asked again.\n  ${pushed.output.match(/Run: (\S+)/)![1]}`), answered.output);
  assert.deepEqual(decisions, []);
});

test("ci approve never carries a yes to another run of the same commit: from the merge queue to main, or to a rerun", async t => {
  // The same title, or another: neither may take it.
  for (const title of ["Ship it?", "Deploy to production?"]) {
    const newest = new Map<string, string>();
    const index = { runFor: async (_repo: string, key: string) => newest.get(key), setRunFor: async (_repo: string, key: string, run: string) => { newest.set(key, run); } } as unknown as RunIndex;
    const context = await setup({ calls: true, index, questions: run => [["deploy", run.startsWith("artifacts-queue") ? "Ship it?" : title]] });
    const { work, port, remote, commit, run, decisions, close } = context;
    t.after(close);
    git(work, "remote", "add", "origin", remote);
    const { bin, env } = cli(context), ci = (...args: string[]) => run(work, [bin, ...args, "--format=text"], { command: cliNode, env });
    const answer = (id: string, decision: string) => fetch(`http://127.0.0.1:${port}/runs/${id}/approvals/deploy-request`, { method: "POST", body: JSON.stringify({ decision }) });
    commit("first");
    assert.equal((await run(work, ["push", "origin", "main"])).status, 0);
    const sha = commit(`ship it ${title}`);
    let queued: string[] | undefined;
    const pushed = await run(work, ["push", "origin", "main"], { onOutput: output => {
      if (queued || !(queued = yeses(output)[0])) return;
      void answer(queueRunId("app", "main", sha), "approved");
    } });
    const [, landed] = yeses(pushed.output);
    assert.notDeepEqual(queued, landed, pushed.output);
    const late = await ci(...queued!);
    assert.equal(late.status, 1, late.output);
    assert.ok(late.output.includes(`It waits on:\n  ${title}  ci ${landed!.join(" ")}\n`), late.output);
    assert.equal(decisions.length, 1);
    assert.equal((await ci(...landed!)).status, 0);
    assert.match(decisions[1]!.path, new RegExp(`^/runs/${landedRunId("app", "main", sha)}/`));

    // A branch's run was rejected; the same commit, pushed again, runs again and asks again.
    git(work, "switch", "--quiet", "-c", "release");
    commit("ship it again");
    const before = yeses((await run(work, ["push", "origin", "release"])).output)[0]!;
    assert.equal((await ci("reject", ...before.slice(1))).status, 1);
    assert.equal((await run(work, ["push", "origin", ":release"])).status, 0);
    const after = yeses((await run(work, ["push", "origin", "release"])).output)[0]!;
    assert.notDeepEqual(before, after);
    decisions.length = 0;
    const stale = await ci(...before);
    assert.equal(stale.status, 1, stale.output);
    assert.ok(stale.output.includes(`It waits on:\n  ${title}  ci ${after.join(" ")}\n`), stale.output);
    assert.deepEqual(decisions, []);
    assert.equal((await ci(...after)).status, 0);
  }
});

test("ci approve and ci reject end with 0 only when the run passed, however slow the answer is", async t => {
  // The host stops following a run that only waits after 0.1 s here: well before the answer is in.
  const context = await setup({ calls: true, answerAfter: 1000, questions: () => [["deploy", "Ship it?"], ["announce", "Tell them?"]] });
  const { work, remote, commit, run, close } = context;
  t.after(close);
  git(work, "remote", "add", "origin", remote);
  commit("first");
  assert.equal((await run(work, ["push", "origin", "main"])).status, 0);
  git(work, "switch", "--quiet", "-c", "release");
  const { bin, env } = cli(context), ci = (args: string[], format = "text") => run(work, [bin, ...args, `--format=${format}`], { command: cliNode, env });
  const ask = async (message: string) => { commit(message); return yeses((await run(work, ["push", "origin", "release"])).output); };
  const [first, second] = await ask("ship it");
  // The other question still waits: this run hasn't passed.
  const waits = await ci(first!);
  assert.equal(waits.status, 1, waits.output);
  assert.match(waits.output, /^Approved: Ship it\? for \w{7} on release\n/);
  assert.match(waits.output, /Error \[CI_RUN_UNFINISHED\]: \w{7} on release waits for another answer: Tell them\?/);
  assert.ok(waits.output.trimEnd().endsWith(`(their no: ci reject ${second!.slice(1).join(" ")})`), waits.output);
  const passed = await ci(second!);
  assert.equal(passed.status, 0, passed.output);
  assert.match(passed.output, /✓ \w{7} on release: checks passed\s*$/);
  assert.equal(passed.output.split(": run http").length - 1, 1, "each line once");
  const [no] = await ask("ship it, or not");
  const rejected = await ci(["reject", ...no!.slice(1)], "json");
  assert.equal(rejected.status, 1, rejected.output);
  assert.match(rejected.output, /"verdict": "✗ \w{7} on release: checks failed"/);
});

test("after its answer, ci approve never asks that question again: neither when the run takes it late, nor when it works on in silence", async t => {
  // Both longer than the command follows a run that says nothing: 0.1 s here, 10 s on a host, ten times over.
  for (const slow of [{ takesAfter: 12_000 }, { worksFor: 12_000 }]) for (const calls of [true, false]) {
    const context = await setup({ calls, ...slow });
    const { work, remote, commit, run, close } = context;
    t.after(close);
    git(work, "remote", "add", "origin", remote);
    git(work, "switch", "--quiet", "-c", "release");
    commit("ship it");
    const [yes] = yeses((await run(work, ["push", "origin", "release"])).output), { bin, env } = cli(context);
    const { status, output } = await run(work, [bin, ...yes!, "--format=text"], { command: cliNode, env });
    assert.match(output, /^Approved: Ship it\? for \w{7} on release\n/);
    assert.doesNotMatch(output, /ask them|ci approve|Approval requested/, JSON.stringify({ slow, calls }));
    assert.doesNotMatch(output, /waits for another answer/);
    if ("worksFor" in slow) assert.equal(status, 0, output);
    else assert.match(output, /Error \[CI_RUN_UNFINISHED\]: \w{7} on release hasn't ended yet/);
  }
});

test("a push whose run built the project's new image has it in its end, in ci profile and in its trace, by its stages", async t => {
  const began = Date.now(), context = await setup({ calls: true, told: () => imageRun(began) }), { work, port, commit, run, close } = context;
  t.after(close);
  commit("first");
  assert.equal((await run(work, ["push", `http://127.0.0.1:${port}/git/app.git`, "main"])).status, 0);
  git(work, "remote", "add", "cloudflare", `http://127.0.0.1:${port}/git/app.git`);
  git(work, "switch", "--quiet", "-c", "feature");
  commit("second");
  const { bin, env } = cli(context), ci = async (...args: string[]) => (await run(work, [bin, ...args], { command: cliNode, env: { ...env, COLUMNS: "80" } })).output;
  const pushed = await ci("push", "--format=text");
  assert.match(pushed, / ran 1\n\n {2}Build the new image {2}2 min 4 s .*█ {2}← longest\n {2}test +36\.5 s /);
  const id = artifactsRunId("app", git(work, "rev-parse", "HEAD"));
  const shown = await ci("profile", id, "--format=text");
  assert.match(shown, /^ +6\.17 +5\.37 +Build the new image +exec +start a machine, check out [^]*^ +11\.55 +12\.22 +Build the new image +exec +build [^]*^ +23\.77 +16\.88 +Build the new image +exec +push [^]*^ +40\.65 +89\.25 +Build the new image +step\.do +wait until Cloudflare can start it /m);
  const json = JSON.parse(await ci("profile", id, "--format=json"));
  assert.deepEqual(json.steps.map((step: { id: string; image?: true; startMs: number; durationMs: number }) => [step.id, step.image, step.startMs, step.durationMs]), [[newImage, true, 6175, 123_725], ["test", undefined, 132_164, 36_455]]);
  assert.deepEqual(json.steps[0].calls.map((call: { name: string; startMs: number; endMs: number }) => [call.name, call.startMs, call.endMs]),
    [["start a machine, check out", 6175, 11549], ["build", 11549, 23767], ["push", 23767, 40651], ["wait until Cloudflare can start it", 40651, 129900]]);
  const { spans } = JSON.parse(await ci("profile", id, "--format=otlp")).resourceSpans[0].scopeSpans[0], build = spans.find((span: { name: string }) => span.name === newImage);
  assert.deepEqual(spans.filter((span: { parentSpanId?: string }) => span.parentSpanId === build.spanId).map((span: { name: string }) => span.name), ["start a machine, check out", "build", "push", "wait until Cloudflare can start it"]);
});

test("ci push ends with what its checks did, from the run's own events: the waterfall for a person, the same as JSON for an agent", async t => {
  const began = Date.now(), step = (type: string, stepName: string, at: number, output?: unknown) => ({ type, stepName, timestamp: began + at, ...(output ? { output } : {}) });
  const runs = (failing: boolean) => [
    step("step_completed", 'check:"lint"-1', 900, { check: "lint", result: "reused" }),
    // Its Container starts, checks out and installs; then its own command.
    step("step_started", 'start:"test"-1', 1000), step("step_completed", 'start:"test"-1', 1500),
    step("step_started", 'command:["test",1]:launch-1', 1500), step("wait_started", 'command:["test",1]:result-1', 1600), step("wait_completed", 'command:["test",1]:result-1', 3000),
    step("wait_started", 'command:["test",2]:result-1', 3000), step("wait_completed", 'command:["test",2]:result-1', 9000),
    step("step_completed", 'check:"test"-1', 9000, failing ? { check: "test", result: "failed", failure: { exitCode: 1, lines: ["src/a.test.ts:3 is wrong"], target: "test" } } : { check: "test", result: "passed", because: { reason: "inputs-changed", files: ["src/a.ts"] } }),
    // In a project's own image, after waiting for a free Container.
    step("wait_started", 'image-1:slot:"e2e":granted-1', 1000), step("wait_completed", 'image-1:slot:"e2e":granted-1', 3000), step("wait_started", 'image-1:command:["e2e",1]:result-1', 3500),
    step("step_completed", 'image-1:check:"e2e"-1', 5000, { check: "e2e", result: "passed", after: ["lint"], because: { reason: "setting-changed", name: "effect-ci", from: "0.1.277", to: "0.1.278" } }),
    ...(failing ? [step("step_completed", 'check:"deploy"-1', 9000, { check: "deploy", result: "cancelled", why: "test failed" })] : [{ type: "workflow_completed", timestamp: began + 9000 }]),
  ];
  let failing = false;
  const context = await setup({ calls: true, told: () => runs(failing) });
  const { work, port, commit, run, close } = context;
  t.after(close);
  commit("first");
  assert.equal((await run(work, ["push", `http://127.0.0.1:${port}/git/app.git`, "main"])).status, 0);
  git(work, "remote", "add", "cloudflare", `http://127.0.0.1:${port}/git/app.git`);
  git(work, "switch", "--quiet", "-c", "feature");
  const { bin, env } = cli(context), ci = (format: string) => run(work, [bin, "push", `--format=${format}`], { command: cliNode, env: { ...env, COLUMNS: "80" } });

  const id = artifactsRunId("app", commit("second")), url = `http://127.0.0.1:${port}/runs/${id}`;
  const shown = await ci("text");
  assert.equal(shown.status, 0, shown.output);
  const end = shown.output.slice(shown.output.search(/^✓ passed/m));
  assert.match(end, /^✓ passed · push \d+\.\d s, then CI \d+\.\d s +ran 2 · reused 1\n\n {2}⚡ lint {2}reused\n/, shown.output);
  assert.match(end, /^ {2}test {4}8\.0 s .*░+█+ {2}← longest {2}src\/a\.ts changed$/m, end);
  assert.match(end, /^ {2}e2e {5}4\.0 s .*░+█+ {2}effect-ci 0\.1\.277 → 0\.1\.278$/m, end);
  assert.ok(end.endsWith(`\n${url}\nci profile · every call\n`), end);
  assert.ok(!/remote: effect-ci: (calls |CI )/.test(shown.output), "only once, and no line for the CLI alone");
  assert.ok(end.split("\n").every(line => line.length <= 80 || line === url), end);

  commit("third");
  const passed = await ci("json"), said = JSON.parse(passed.output.slice(passed.output.indexOf("{")));
  assert.deepEqual([said.schemaVersion, said.ok, said.command, said.branch, said.run.where, said.containers, said.longest, said.reused], [2, true, "push", "feature", "host", 1, "test", ["lint"]], passed.output);
  assert.deepEqual(said.steps, [
    { id: "test", status: "ran", durationMs: 8000, why: { reason: "inputs-changed", files: ["src/a.ts"] }, timeMs: { machine: 2000, exec: 6000 } },
    { id: "e2e", status: "ran", durationMs: 4000, why: { reason: "setting-changed", name: "effect-ci", from: "0.1.277", to: "0.1.278" }, timeMs: { waiting: 2000, machine: 500, exec: 1500 } },
    { id: "lint", status: "reused" },
  ]);
  assert.ok(said.pushMs > 0 && said.ciMs >= 0 && said.more === `ci profile ${said.run.id} --format=json`);
  assert.equal(said.lines, undefined, "small: the run's output isn't in it");

  // `ci profile` looks back at it, whole or one check of it, in the same shape.
  const profile = async (...args: string[]) => (await run(work, [bin, "profile", ...args], { command: cliNode, env })).output;
  const whole = JSON.parse(await profile("--format=json"));
  assert.deepEqual([whole.schemaVersion, whole.command, whole.run, whole.longest], [2, "profile", said.run, "test"]);
  assert.deepEqual(whole.steps.map((step: { id: string; status: string }) => [step.id, step.status]), [["test", "ran"], ["e2e", "ran"], ["lint", "reused"]]);
  const one = JSON.parse(await profile("test", "--format=json"));
  assert.deepEqual([one.step, one.steps.length, one.steps[0].calls.map((call: { name: string }) => call.name)], ["test", 1, ["start", "command 1", "command 2", "check"]], JSON.stringify(one));
  assert.match(await profile("e2e"), /^e2e ran: effect-ci 0\.1\.277 → 0\.1\.278\nIn seconds\. 0 = the first of these calls\.[^]* 2\.00 {2}e2e {2}workflow {2}waitForEvent: slot [^]*^Total: 4\.10 s, not covered: /m, "from the answer it waited for");
  // With the checks it waited for, as the host's own event says.
  const needed = JSON.parse(await profile("e2e", "--format=json"));
  assert.deepEqual([needed.step, needed.steps.map((step: { id: string }) => step.id), needed.steps[0].needs], ["e2e", ["e2e", "lint"], ["lint"]]);
  assert.match(await profile("lint"), new RegExp(`lint reused in ${said.run.id}: nothing it reads changed`));
  assert.match(await profile(), /^test ran: src\/a\.ts changed\ne2e ran: effect-ci 0\.1\.277 → 0\.1\.278\n/m);
  assert.match(await profile(id, "test"), /^Total: 8\.00 s/m);
  // A pushed commit as an OpenTelemetry trace: the push, then its checks by the host's clock. No address of the host.
  const text = await profile("HEAD", "--format=otlp"), spans: ReadonlyArray<{ name: string; spanId: string; parentSpanId?: string; startTimeUnixNano: string; endTimeUnixNano: string; attributes: ReadonlyArray<{ key: string; value: Record<string, unknown> }> }> = JSON.parse(text).resourceSpans[0].scopeSpans[0].spans;
  const spanOf = (name: string) => spans.find(span => span.name === name)!, lasted = (name: string) => Number(BigInt(spanOf(name).endTimeUnixNano) - BigInt(spanOf(name).startTimeUnixNano)) / 1e6;
  assert.deepEqual([spans.filter(span => !span.parentSpanId).map(span => span.name), lasted("test"), lasted("e2e"), lasted("lint")], [["CI"], 8000, 4000, 0], text);
  assert.deepEqual(Object.fromEntries(spanOf("e2e").attributes.map(({ key, value }) => [key, Object.values(value)[0]])), { "cicd.pipeline.task.name": "e2e", "cicd.pipeline.task.run.result": "success", "effect_ci.status": "ran", "effect_ci.reused": false, "effect_ci.why": "effect-ci 0.1.277 → 0.1.278" });
  assert.deepEqual(spanOf("CI").attributes.find(({ key }) => key === "cicd.pipeline.result")?.value, { stringValue: "success" }, "its run is over");
  assert.equal(spans.find(span => span.name === "command 2")!.parentSpanId, spanOf("test").spanId);
  assert.doesNotMatch(text, /127\.0\.0\.1|https?:|::effect-ci/);
  assert.equal(await profile("deploy"), "deploy hasn't run here yet: ci run deploy\n");

  failing = true;
  commit("broken");
  const red = await ci("json"), failure = JSON.parse(red.output.slice(red.output.indexOf("{\n")));
  assert.equal(red.status, 1, red.output);
  assert.deepEqual([failure.schemaVersion, failure.ok, failure.error.code], [2, false, "CI_WORKFLOW_FAILED"]);
  assert.deepEqual(failure.steps.map((step: { id: string; status: string; why?: object }) => [step.id, step.status, step.why]),
    [["test", "failed", undefined], ["e2e", "ran", { reason: "setting-changed", name: "effect-ci", from: "0.1.277", to: "0.1.278" }], ["lint", "reused", undefined], ["deploy", "skipped", { reason: "waits-for", step: "test" }]]);
  assert.ok(failure.error.details.lines.some((line: string) => line.includes("src/a.test.ts:3 is wrong")), red.output);
});

test("real git: a shallow clone pushes a parentless commit to an internal ref, --force --quiet", async t => {
  const { work, remote, commit, push, run, storageHead, close } = await setup();
  t.after(close);
  commit("first");
  assert.equal((await push("main")).status, 0);
  commit("second");
  // A shallow clone sends `shallow <sha>` before its commands; the first command carries the capabilities.
  const shallow = join(work, "..", "shallow");
  assert.equal((await run(work, ["clone", "--quiet", "--depth", "1", `file://${work}`, shallow])).status, 0);
  const tree = execFileSync("git", ["commit-tree", "HEAD^{tree}", "-m", "docs"], { cwd: shallow, encoding: "utf8",
    env: { ...process.env, GIT_AUTHOR_NAME: "d", GIT_AUTHOR_EMAIL: "d@x", GIT_COMMITTER_NAME: "d", GIT_COMMITTER_EMAIL: "d@x" } }).trim();
  const result = await run(shallow, ["push", "--force", "--quiet", remote, `${tree}:refs/effect-ci/docs/main`]);
  assert.equal(result.status, 0, result.output);
  assert.equal(storageHead("refs/effect-ci/docs/main"), tree);
});

test("effect-ci push --force replaces a rewritten branch (a rebased PR the bridge mirrors)", async t => {
  const context = await setup();
  const { work, port, commit, run, storageHead, close } = context;
  t.after(close);
  commit("first");
  assert.equal((await run(work, ["push", `http://127.0.0.1:${port}/git/app.git`, "main"])).status, 0);
  git(work, "remote", "add", "cloudflare", `http://127.0.0.1:${port}/git/app.git`);
  git(work, "switch", "--quiet", "-c", "feature");
  commit("feature");
  const { bin, env } = cli(context);
  assert.equal((await run(work, [bin, "push", "--format=text"], { command: cliNode, env })).status, 0);
  git(work, "commit", "--quiet", "--amend", "-m", "feature, rebased");
  const rewritten = git(work, "rev-parse", "HEAD");
  const refused = await run(work, [bin, "push", "--format=text"], { command: cliNode, env });
  assert.notEqual(refused.status, 0, refused.output);
  assert.match(refused.output, /rejected|fetch first|non-fast-forward/);
  const forced = await run(work, [bin, "push", "--force", "--format=text"], { command: cliNode, env });
  assert.equal(forced.status, 0, forced.output);
  assert.equal(storageHead("refs/heads/feature"), rewritten);
});

test("effect-ci merge asks the host once before its push, and for commits only when this clone lacks main's", { timeout: 60_000 }, async t => {
  const context = await setup();
  const { dir, work, port, commit, run, storageHead, storageGit, close } = context;
  t.after(close);
  const url = `http://127.0.0.1:${port}/git/app.git`, { bin, env } = cli(context);
  commit("first");
  assert.equal((await run(work, ["push", url, "main"])).status, 0);
  git(work, "remote", "add", "cloudflare", url);
  /** `ci merge`, and which of Git's commands asked the host for something. */
  const merge = async (...args: ReadonlyArray<string>) => {
    const trace = join(dir, "trace"), requests = join(dir, "requests"); writeFileSync(trace, ""); writeFileSync(requests, "");
    const { status, output } = await run(work, [bin, "merge", ...args, "--format=text"], { command: cliNode, env: { ...env, GIT_TRACE: trace, GIT_TRACE_CURL: requests, GIT_TRACE_CURL_NO_DATA: "1" }, timeout: 40_000 });
    return { status, output, reads: [...readFileSync(requests, "utf8").matchAll(/Send header: (GET|POST) \S*git-upload-pack /g)].length, asked: [...readFileSync(trace, "utf8").matchAll(/trace: built-in: git (ls-remote|fetch|push) /g)].map(match => match[1]) };
  };
  const main = () => storageHead("refs/heads/main")!, tree = (revision: string) => storageGit("rev-parse", `${revision}^{tree}`);

  git(work, "switch", "--quiet", "-c", "one");
  const one = commit("one"), before = main();
  assert.equal((await run(work, ["push", url, "one"])).status, 0);
  const pushed = await merge();
  assert.equal(pushed.status, 0, pushed.output);
  assert.deepEqual(pushed.asked, ["ls-remote", "push"], pushed.output); assert.equal(pushed.reads, 1, "in one request");
  assert.deepEqual([storageGit("rev-parse", `${main()}^`), tree(main())], [before, tree(one)]);

  // Main's new commit was made here, so it is here. This branch was never pushed: it goes up with the merge.
  git(work, "switch", "--quiet", "-C", "two", main());
  const two = commit("two"), unpushed = await merge("--into", "main");
  assert.equal(unpushed.status, 0, unpushed.output);
  assert.deepEqual(unpushed.asked, ["ls-remote", "push"], unpushed.output);
  assert.equal(storageHead("refs/heads/two"), two); assert.equal(tree(main()), tree(two));

  // Another clone lands a commit this one never saw: it is fetched, and this branch doesn't land over it.
  git(work, "switch", "--quiet", "-C", "three", main());
  commit("three");
  const other = join(dir, "other");
  assert.equal((await run(dir, ["clone", "--quiet", url, other])).status, 0);
  writeFileSync(join(other, "theirs.txt"), "theirs"); git(other, "add", "-A");
  git(other, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "--quiet", "-m", "theirs");
  assert.equal((await run(other, ["push", url, "HEAD:main"])).status, 0);
  const theirs = main(), refused = await merge();
  assert.notEqual(refused.status, 0);
  assert.deepEqual(refused.asked, ["ls-remote", "fetch"], refused.output);
  assert.match(refused.output, new RegExp(`main is at ${theirs.slice(0, 7)}, which three does not contain`));
  assert.doesNotMatch(refused.output, /fatal:/, "Git's own words add nothing");
  assert.equal(main(), theirs); assert.equal(storageHead("refs/heads/three"), undefined);

  // Rebased onto it, it lands; and what is there already isn't landed again.
  git(work, "rebase", "--quiet", theirs);
  assert.equal((await merge()).status, 0);
  git(work, "switch", "--quiet", "-C", "four", main());
  const nothing = await merge();
  assert.match(nothing.output, /Nothing to merge: main is already at /); assert.deepEqual(nothing.asked, ["ls-remote"]);
});

test("effect-ci merge in GitHub Actions ends once main decides, even while the branch pushed with it waits for approval", { timeout: 60_000 }, async t => {
  const context = await setup();
  const { work, port, commit, run, storageHead, storageGit, close } = context;
  t.after(close);
  commit("first");
  assert.equal((await run(work, ["push", `http://127.0.0.1:${port}/git/app.git`, "main"])).status, 0);
  git(work, "remote", "add", "cloudflare", `http://127.0.0.1:${port}/git/app.git`);
  git(work, "switch", "--quiet", "-c", "retitle");
  // Every run asks "Ship it?": main's queue run, main's own run once it landed, and the branch's own run.
  commit("ship it");
  const { bin, env } = cli(context);
  const answered = new Set<string>();
  const merged = await run(work, [bin, "merge", "--format=text"], { command: cliNode, env: { ...env, GITHUB_ACTIONS: "true" }, timeout: 40_000, onOutput: output => {
    // main's: the queue run, then main's own run of the landed commit, which the push follows after landing.
    for (const [, run] of output.matchAll(/  Run: (\S+artifacts-(?:queue|landed)-\S+)/g)) {
      if (answered.has(run!)) continue;
      answered.add(run!);
      void fetch(`${run}/approvals/deploy-request`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ decision: "approved" }) });
    }
  } });
  assert.equal(answered.size, 2, merged.output);
  assert.equal(merged.status, 0, merged.output);
  assert.match(merged.output, /remote: effect-ci: ✓ main \w{7}: checks passed/, merged.output);
  assert.match(merged.output, /remote: effect-ci: ✓ main → \w{7}/, merged.output);
  assert.match(merged.output, /remote: effect-ci: retitle \w{7}: still running; follow it at http:\/\/127\.0\.0\.1:\d+\/runs\/artifacts-app-[\w-]+/, merged.output);
  assert.equal(storageGit("log", "-1", "--format=%s", storageHead("refs/heads/main")!), "retitle");
});
