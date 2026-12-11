// The Git endpoint with a real `git` client on one side and real Git storage
// (`git http-backend`, standing in for Artifacts) on the other: what users and
// agents see from `git push`, clone and fetch.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { artifactsRunId } from "./artifacts-push.ts";
import { gitEndpoint } from "./git-endpoint.ts";
import { gitReader } from "./git-reader.test-support.ts";
import { memoryQueues } from "./merge-queue.ts";

const httpBackend = spawnSync("git", ["--exec-path"], { encoding: "utf8" }).stdout.trim() + "/git-http-backend";
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const listen = (server: Server) => new Promise<number>(resolve => server.listen(0, "127.0.0.1", () => resolve((server.address() as { port: number }).port)));

/** Storage: bare repositories served by git http-backend (CGI). */
const storage = async (root: string) => {
  const server = createServer((request, response) => {
    const url = new URL(request.url!, "http://storage");
    const child = spawn(httpBackend, [], { env: { ...process.env, GIT_PROJECT_ROOT: root, GIT_HTTP_EXPORT_ALL: "1",
      PATH_INFO: url.pathname, QUERY_STRING: url.search.slice(1), REQUEST_METHOD: request.method!, CONTENT_TYPE: request.headers["content-type"] ?? "",
      REMOTE_USER: "host", REMOTE_ADDR: "127.0.0.1" } });
    request.pipe(child.stdin);
    let head = Buffer.alloc(0), sent = false;
    child.stdout.on("data", (chunk: Buffer) => {
      if (sent) return void response.write(chunk);
      head = Buffer.concat([head, chunk]);
      const end = head.indexOf("\r\n\r\n");
      if (end < 0) return;
      const headers: string[] = head.subarray(0, end).toString().split("\r\n");
      const status = Number(headers.find(line => line.startsWith("Status:"))?.split(" ")[1] ?? 200);
      response.writeHead(status, Object.fromEntries(headers.filter(line => !line.startsWith("Status:")).map(line => line.split(/:\s*/, 2) as [string, string])));
      response.write(head.subarray(end + 4));
      sent = true;
    });
    child.on("close", () => response.end());
  });
  return { server, port: await listen(server) };
};

const setup = async () => {
  const dir = mkdtempSync(join(tmpdir(), "effect-ci-git-endpoint-"));
  const bare = join(dir, "storage");
  execFileSync("mkdir", ["-p", bare]);
  const backend = await storage(bare);
  const repoPath = (name: string) => join(bare, `${name}.git`);
  const states = new Map<string, string>();
  const started: string[] = [];
  const has = (revision: string, word: string) => spawnSync("git", ["grep", "-q", word, revision], { cwd: repoPath("app") }).status === 0;
  // A run fails when any file of its commit says "broken"; one that says "ship" waits
  // for approval of its deploy step, and passes when approved.
  const workflow = {
    create: async ({ id, params }: { id: string; params: { revision: string } }) => {
      if (states.has(id)) throw Error("exists");
      started.push(id);
      states.set(id, has(params.revision, "broken") ? "errored" : has(params.revision, "ship") ? "waiting" : "complete");
    },
    get: async (id: string) => {
      if (!states.has(id)) throw Error("not found");
      return { status: async () => ({ status: states.get(id), ...(states.get(id) === "complete" ? { output: {} } : {}) }) };
    },
  } as unknown as Workflow<never>;
  const ARTIFACTS = {
    create: async (name: string) => {
      execFileSync("git", ["init", "--quiet", "--bare", "-b", "main", repoPath(name)]);
      git(repoPath(name), "config", "http.receivepack", "true");
      return {};
    },
    get: async (name: string) => {
      const path = repoPath(name);
      return {
        info: async () => { git(path, "rev-parse", "--git-dir"); return { remote: `http://127.0.0.1:${backend.port}/${name}.git`, defaultBranch: "main" }; },
        log: async ({ ref }: { ref: string }) => { try { return [{ hash: git(path, "rev-parse", "--verify", `${ref}^{commit}`) }]; } catch { return []; } },
        ...gitReader(path),
        createToken: async () => ({ plaintext: "token" }),
        revokeToken: async () => true,
        [Symbol.dispose]() {},
      };
    },
  } as unknown as Artifacts;
  const environment = { ARTIFACTS, EFFECT_CI_ARTIFACTS_NAMESPACE: "acme-ci" };
  const queue = memoryQueues({ environment, workflow });
  // The host's approval route (github-cloudflare's resolveApproval): the decision ends the wait.
  const decisions: Array<{ path: string; authorization?: string; body: unknown }> = [];
  // The run's event stream: a waiting run published its request (github-cloudflare's approval handler).
  const events = async (id: string, cursor?: number) => new Response(states.get(id) === "waiting" && cursor === undefined
    ? `${JSON.stringify({ eventId: 1, type: "step_completed", stepName: "approval:request:deploy-1", output: { approval: {
      requestId: "deploy-request", stepId: "deploy", title: "Ship it?", summary: "Lint and build passed.",
      path: `runs/${id}/approvals/deploy-request` } } })}\n` : "");
  const host = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const body = request.method === "POST" ? Buffer.concat(chunks) : undefined;
    const approval = request.url!.match(/^\/runs\/([^/]+)\/approvals\/deploy-request$/);
    if (approval && request.method === "POST") {
      const decision = JSON.parse(body!.toString()) as { decision: string };
      decisions.push({ path: request.url!, ...(request.headers.authorization ? { authorization: request.headers.authorization } : {}), body: decision });
      states.set(approval[1]!, decision.decision === "approved" ? "complete" : "errored");
      return void response.writeHead(200).end("{}");
    }
    const answer = await gitEndpoint(new Request(`http://host${request.url}`, { method: request.method!, ...(body ? { body } : {}),
      headers: Object.entries(request.headers).filter(([, value]) => typeof value === "string") as [string, string][] }), {
      environment, workflow, queue, pollMs: 20,
      runUrl: id => `http://127.0.0.1:${port}/runs/${id}`, events,
    });
    response.writeHead(answer.status, Object.fromEntries(answer.headers));
    if (answer.body) for await (const chunk of answer.body) response.write(chunk);
    response.end();
  });
  const port = await listen(host);
  const remote = `http://127.0.0.1:${port}/git/app.git`;
  const work = join(dir, "work");
  execFileSync("git", ["init", "--quiet", "-b", "main", work]);
  for (const [key, value] of [["user.name", "agent"], ["user.email", "agent@example.invalid"], ["commit.gpgsign", "false"]]) git(work, "config", key!, value!);
  const commit = (message: string) => { writeFileSync(join(work, "file.txt"), `${message}\n`); git(work, "add", "."); git(work, "commit", "--quiet", "-m", message); return git(work, "rev-parse", "HEAD"); };
  // Async: the host serves from this same process.
  // A command other than git: its stdout too. `onOutput` sees everything so far, as it arrives.
  const run = (cwd: string, args: string[], options: { command?: string; env?: NodeJS.ProcessEnv;
    onOutput?: (output: string, child: ChildProcessWithoutNullStreams) => void } = {}) =>
    new Promise<{ status: number | null; output: string }>(resolve => {
      const child = spawn(options.command ?? "git", args, { cwd, ...(options.env ? { env: options.env } : {}) });
      let output = "";
      const take = (chunk: Buffer) => { output += chunk; options.onOutput?.(output, child); };
      child.stderr.on("data", take);
      if (options.command) child.stdout.on("data", take);
      child.on("close", status => resolve({ status, output }));
    });
  const push = (...refspecs: string[]) => run(work, ["push", remote, ...refspecs]);
  const storageHead = (ref: string) => { try { return git(repoPath("app"), "rev-parse", "--verify", ref); } catch { return undefined; } };
  const storageGit = (...args: string[]) => git(repoPath("app"), ...args);
  return { dir, work, remote, port, commit, push, run, storageHead, storageGit, started, decisions,
    close: () => { host.close(); backend.server.close(); rmSync(dir, { recursive: true, force: true }); } };
};

test("real git: push to main through the host lands only green commits, with the reason on red", async t => {
  const { work, remote, commit, push, run, storageHead, started, close } = await setup();
  t.after(close);
  // First push: creates the repository and gates main from nothing.
  const first = commit("first");
  let result = await push("main");
  assert.equal(result.status, 0, result.output);
  assert.match(result.output, /remote: effect-ci: checking \w{7} on main \(nothing yet\)/);
  assert.match(result.output, /remote: effect-ci: ✓ main → \w{7}/);
  assert.equal(storageHead("refs/heads/main"), first);
  assert.equal(storageHead(`refs/effect-ci/candidates/${first}`), undefined, "the candidate ref is gone");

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

  // Clone and fetch through the host too.
  const clone = join(work, "..", "clone");
  assert.equal((await run(work, ["clone", "--quiet", remote, clone])).status, 0);
  assert.equal(git(clone, "rev-parse", "HEAD"), first);
  void red;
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
  assert.ok(started.includes(artifactsRunId("app", landed)), "the landed commit had its own run");
});

test("real git: a run that waits for approval says where to answer it, and the push follows it to the end", async t => {
  const { work, port, commit, run, decisions, close } = await setup();
  t.after(close);
  commit("first");
  assert.equal((await run(work, ["push", `http://127.0.0.1:${port}/git/app.git`, "main"])).status, 0);
  commit("ship it");
  const answer = /remote: effect-ci:   Answer: POST \{"decision":"approved"\} or \{"decision":"rejected"\} to (\S+)/;
  let asked = false;
  const result = await run(work, ["push", `http://127.0.0.1:${port}/git/app.git`, "HEAD:refs/heads/release"], {
    onOutput: output => {
      const url = output.match(answer)?.[1];
      if (!url || asked) return;
      asked = true;
      void fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ decision: "approved" }) });
    },
  });
  assert.equal(result.status, 0, result.output);
  assert.match(result.output, /remote: effect-ci: ⏸ Approval requested: Ship it\?\s*\nremote: effect-ci:   Lint and build passed\.\s*\nremote: effect-ci:   Run: http:\/\/127\.0\.0\.1:\d+\/runs\/\S+\s*\nremote: effect-ci:   Answer: /, result.output);
  assert.match(result.output, /remote: effect-ci: ✓ release \w{7}: checks passed/, result.output);
  assert.deepEqual(decisions.map(({ body }) => body), [{ decision: "approved" }]);
});

/** `effect-ci push` from this checkout's CLI, signed in to the host with an API token. */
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
    process.execPath, bin, "push", "--format=text"], { command: "python3", env, onOutput: (output, child) => {
    if (answered || !output.includes("[approve=y / reject=n / leave waiting=Enter]")) return;
    answered = true;
    child.stdin.write("y\n");
  } });
  // What the person saw, without the terminal's cursor moves.
  const shown = result.output.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "").replace(/\r/g, "");
  assert.equal(result.status, 0, shown);
  assert.match(shown, /remote: effect-ci: ⏸ Approval requested: Ship it\?\s*\nremote: effect-ci: {3}Lint and build passed\.\s*\nremote: effect-ci: {3}Run: \S+\s*\nremote: effect-ci: {3}Answer: [^\n]+\nShip it\? \[approve=y \/ reject=n \/ leave waiting=Enter\] y\n {2}Approved\.\n/, shown);
  assert.match(shown, /Approved\.\nremote: effect-ci: ✓ release \w{7}: checks passed/, shown);
  assert.doesNotMatch(shown, /::effect-ci-push-approval::/, "the machine line is the CLI's, not the person's");
  assert.deepEqual(decisions, [{ path: decisions[0]?.path, authorization: "Bearer push-token", body: { decision: "approved" } }]);
  assert.match(decisions[0]!.path, /^\/runs\/artifacts-app-\w+\/approvals\/deploy-request$/);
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
    process.execPath, bin, "push", "--format=text"], { command: "python3", env, onOutput: output => {
    const url = output.match(/Answer: POST \{"decision":"approved"\} or \{"decision":"rejected"\} to (\S+)/)?.[1];
    if (asked || !url || !output.includes("leave waiting=Enter]")) return;
    asked = true;
    void fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ decision: "approved" }) });
  } });
  const shown = result.output.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "").replace(/\r/g, "");
  assert.equal(result.status, 0, shown);
  assert.match(shown, /leave waiting=Enter\] \n?remote: effect-ci: ✓ release \w{7}: checks passed/, shown);
  assert.deepEqual(decisions.map(({ authorization }) => authorization), [undefined], "only the other answer was sent");
});

test("effect-ci push --format=json: says where to answer on stderr, keeps following, and fails when the run is rejected", async t => {
  const context = await setup();
  const { work, port, commit, run, close } = context;
  t.after(close);
  commit("first");
  assert.equal((await run(work, ["push", `http://127.0.0.1:${port}/git/app.git`, "main"])).status, 0);
  git(work, "remote", "add", "cloudflare", `http://127.0.0.1:${port}/git/app.git`);
  git(work, "switch", "--quiet", "-c", "release");
  commit("ship it");
  const { bin, env } = cli(context);
  let asked = false;
  const result = await run(work, [bin, "push", "--format=json"], { command: process.execPath, env, onOutput: output => {
    const url = output.match(/Answer: POST \{"decision":"approved"\} or \{"decision":"rejected"\} to (\S+)/)?.[1];
    if (!url || asked) return;
    asked = true;
    void fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ decision: "rejected" }) });
  } });
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /^⏸ Approval requested: Ship it\?\n {2}Lint and build passed\.\n {2}Run: http:\/\/127\.0\.0\.1:\d+\/runs\/\S+\n {2}Answer: /m);
  const failure = JSON.parse(result.output.slice(result.output.indexOf("\n{\n") + 1));
  assert.match(failure.error.message, /^✗ release \w{7}: checks failed$/);
  assert.deepEqual(failure.error.details.approvals.map(({ stepId, title }: { stepId: string; title: string }) => ({ stepId, title })), [{ stepId: "deploy", title: "Ship it?" }]);
  assert.doesNotMatch(result.output, /::effect-ci-push-approval::/);
});

test("real git: a shallow clone pushes a parentless commit to an internal ref, --force --quiet (the docs push)", async t => {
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
