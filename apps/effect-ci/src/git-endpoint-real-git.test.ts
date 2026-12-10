// The Git endpoint with a real `git` client on one side and real Git storage
// (`git http-backend`, standing in for Artifacts) on the other: what users and
// agents see from `git push`, clone and fetch.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { artifactsRunId } from "./artifacts-push.ts";
import { gitEndpoint } from "./git-endpoint.ts";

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
  // A run passes unless its commit's message says "broken".
  const workflow = {
    create: async ({ id, params }: { id: string; params: { revision: string } }) => {
      if (states.has(id)) throw Error("exists");
      started.push(id);
      states.set(id, git(repoPath("app"), "log", "-1", "--format=%s", params.revision).includes("broken") ? "errored" : "complete");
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
        readCommit: async (hash: string) => {
          try {
            const body = git(path, "cat-file", "commit", hash);
            return { hash, treeHash: body.match(/^tree (\S+)/m)![1], parents: [...body.matchAll(/^parent (\S+)/gm)].map(match => match[1]) };
          } catch { return null; }
        },
        createToken: async () => ({ plaintext: "token" }),
        revokeToken: async () => true,
        [Symbol.dispose]() {},
      };
    },
  } as unknown as Artifacts;
  const host = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const body = request.method === "POST" ? Buffer.concat(chunks) : undefined;
    const answer = await gitEndpoint(new Request(`http://host${request.url}`, { method: request.method!, ...(body ? { body } : {}),
      headers: Object.entries(request.headers).filter(([, value]) => typeof value === "string") as [string, string][] }), {
      environment: { ARTIFACTS, EFFECT_CI_ARTIFACTS_NAMESPACE: "acme-ci" }, workflow,
      runUrl: id => `http://host/runs/${id}`, events: async () => new Response(""),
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
  const run = (cwd: string, args: string[]) => new Promise<{ status: number | null; output: string }>(resolve => {
    const child = spawn("git", args, { cwd });
    let output = "";
    child.stderr.on("data", chunk => { output += chunk; });
    child.on("close", status => resolve({ status, output }));
  });
  const push = (...refspecs: string[]) => run(work, ["push", remote, ...refspecs]);
  const storageHead = (ref: string) => { try { return git(repoPath("app"), "rev-parse", "--verify", ref); } catch { return undefined; } };
  return { work, remote, commit, push, run, storageHead, started, close: () => { host.close(); backend.server.close(); rmSync(dir, { recursive: true, force: true }); } };
};

test("real git: push to main through the host lands only green commits, with the reason on red", async t => {
  const { work, remote, commit, push, run, storageHead, started, close } = await setup();
  t.after(close);
  // First push: creates the repository and gates main from nothing.
  const first = commit("first");
  let result = await push("main");
  assert.equal(result.status, 0, result.output);
  assert.match(result.output, /remote: effect-ci: checking \w{7} before main moves \(main is at nothing yet\)/);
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
