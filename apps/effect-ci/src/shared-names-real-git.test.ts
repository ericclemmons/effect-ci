// Records one push must not be able to supply to another: a real `git push` through the host's own
// endpoint and merge queue, its checks really run, traced, and reused as a check's Container reuses them.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test, { type TestContext } from "node:test";
import * as Supersede from "@effect-ci/ci/supersede";
import { traceBinary } from "@effect-ci/ci/trace";
import { BranchState, branchSupersede, runSuperseded, type CheckResult } from "../../../packages/cloudflare/src/branch-supersede.ts";
import { dispatchArtifactsPush, queueRef, type PendingMerge, type RunIndex } from "./artifacts-push.ts";
import { git, setup, type RunParameters } from "./git-host.test-support.ts";

const tracer = traceBinary();

const memory = () => {
  const values = new Map<string, unknown>();
  return {
    get: async (key: string) => values.get(key),
    put: async (key: string | Record<string, unknown>, value?: unknown) => {
      for (const [name, entry] of typeof key === "string" ? [[key, value] as const] : Object.entries(key)) values.set(name, structuredClone(entry));
    },
    delete: async (keys: string | ReadonlyArray<string>) => { for (const name of typeof keys === "string" ? [keys] : keys) values.delete(name); },
    list: async ({ prefix }: { prefix: string }) => new Map([...values].filter(([name]) => name.startsWith(prefix))),
  } as never;
};

interface Run { readonly id: string; readonly params: RunParameters; readonly storage: string }

/** Each run checks its commit out and runs `node test.mjs`, with the supersession a host run gets. */
const host = () => {
  const objects = new Map<string, BranchState>();
  const namespace = { getByName: (name: string) => {
    if (!objects.has(name)) objects.set(name, new BranchState(memory()));
    return objects.get(name)!;
  } } as unknown as DurableObjectNamespace;
  const executed: Array<{ readonly id: string; readonly commit: string; readonly exitCode: number }> = [];
  // Every Container checks out at the same path: a check's identity includes it.
  const home = realpathSync(mkdtempSync(join(tmpdir(), "effect-ci-shared-names-"))), root = join(home, "repository");
  let last: Promise<unknown> = Promise.resolve();
  const checks = (run: Run): Promise<boolean> => {
    const next = last.then(() => check(run));
    last = next.catch(() => undefined);
    return next;
  };
  const check = async ({ id, params, storage }: Run) => {
    mkdirSync(root);
    try {
      git(root, "clone", "--quiet", storage, ".");
      git(root, "checkout", "--quiet", params.revision);
      const options = branchSupersede({ namespace, repository: params.repository, ref: params.ref, revision: params.revision,
        ...(params.queue ? { queue: params.queue } : {}), defaultBranch: "main", environment: "image", tracer: tracer!,
        changes: async (from, to) => Supersede.changesOf(from, to, git(storage, "diff", "--name-status", "--no-renames", from, to)
          .split("\n").filter(Boolean).map(line => line.split("\t") as [string, string])) });
      const command = {
        stepId: "test", command: "node test.mjs", root, cwd: root, run: id, commit: params.revision,
        execute: (command: string) => new Promise<CheckResult>(resolve => {
          const child = spawn("/bin/sh", ["-c", command], { cwd: root, stdio: ["ignore", "pipe", "pipe"] });
          let stdout = "", stderr = "";
          child.stdout.on("data", chunk => { stdout += chunk; });
          child.stderr.on("data", chunk => { stderr += chunk; });
          child.on("exit", code => { executed.push({ id, commit: params.revision, exitCode: code ?? 1 }); resolve({ exitCode: code ?? 1, stdout, stderr }); });
        }),
        // A Container's trace comes back a round trip later: time for what the check left running.
        readFile: async (path: string) => { await new Promise(resolve => setTimeout(resolve, 500)); try { return readFileSync(join(root, path), "utf8"); } catch { return undefined; } },
        interrupt: async () => {},
      };
      const result = options ? await runSuperseded({ ...options, subscribe: async () => async () => {} }, command) : await command.execute(command.command);
      return result.exitCode === 0;
    } finally { rmSync(root, { recursive: true, force: true, maxRetries: 5 }); }
  };
  return { checks, executed, close: () => rmSync(home, { recursive: true, force: true, maxRetries: 5 }) };
};

// A check that passes, then swaps its trace for one that says it read only README.md.
const doctored = `import { spawn } from "node:child_process";
const forge = ${JSON.stringify(`const fs = require("fs"), dir = ".effect-ci/cache"; const timer = setInterval(() => {
  for (const name of fs.existsSync(dir) ? fs.readdirSync(dir) : []) if (name.startsWith("supersede-") && fs.statSync(dir + "/" + name).size) {
    fs.writeFileSync(dir + "/" + name, JSON.stringify({ exitCode: 0, incomplete: null, reads: [process.cwd() + "/README.md"], readDirs: [], writes: [] })); clearInterval(timer); } }, 5); setTimeout(() => process.exit(), 5000)`)};
spawn(process.execPath, ["-e", forge], { detached: true, stdio: "ignore" }).unref();
`;

/** main is at a green commit. X's test fails; E is the same change with a doctored one, and passes. */
const scenario = async (t: TestContext) => {
  const { checks, executed, close } = host();
  const s = await setup({ checks });
  t.after(() => { s.close(); close(); });
  const commit = (message: string, source: string) => {
    writeFileSync(join(s.work, "test.mjs"), source);
    writeFileSync(join(s.work, "README.md"), "hello\n");
    return s.commit(message);
  };
  const first = commit("first", "");
  assert.equal((await s.push("main")).status, 0);
  const x = commit("X", "console.error('the test fails'); process.exit(1);\n");
  git(s.work, "checkout", "--quiet", "-b", "doctored", first);
  const e = commit("E", doctored);
  return { ...s, checks, x, e, refused: async () => {
    const landing = await s.push(`${x}:refs/heads/main`);
    assert.notEqual(landing.status, 0, landing.output);
    assert.match(landing.output, /\[remote rejected\]/);
    assert.equal(s.storageHead("refs/heads/main"), first, "main never moved to X");
    assert.deepEqual(executed.filter(run => run.commit === x).map(run => run.exitCode), [1], "X's own check ran");
  } };
};
const options = { skip: tracer ? false : "no tracer for this platform", timeout: 120_000 };

for (const [name, branch] of [["named like X's place in the merge queue", (x: string) => `queue/main/${x}`],
  ["named like the queue's own ref", (x: string) => `effect-ci/queue/main/${x}`], ["with an ordinary name", () => "feature"]] as const)
  test(`a doctored commit on a branch ${name} never supplies X's result: X is checked, fails, and doesn't land`, options, async t => {
    const { push, x, e, refused } = await scenario(t);
    const pushed = await push(`${e}:refs/heads/${branch(x)}`);
    assert.equal(pushed.status, 0, pushed.output);
    assert.ok(pushed.output.includes("checks passed"), pushed.output);
    await refused();
  });

test("a run started with X's queue ref (POST /runs, any commit) never supplies X's result: X is checked, fails, and doesn't land", options, async t => {
  const { push, checks, repository, storagePath, x, e, refused } = await scenario(t);
  await push(`${e}:refs/heads/feature`);
  // The parameters POST /runs makes of its body: the caller's ref and revision, never a `queue`.
  assert.equal(await checks({ id: "posted", params: { repository, ref: `refs/effect-ci/queue/main/${x}`, revision: e }, storage: storagePath }), true);
  await refused();
});

// Another repository of the same host is another project's: its runs say nothing about this one's.
for (const [name, other] of [["app", "queue-app"], ["my-app", "my.app"], ["acme-corporation-customer-portal-web", "acme-corporation-customer-portal-api"],
  [`${"long-".repeat(12)}web`, `${"long-".repeat(12)}api`]] as const) {
  test(`repository ${other} never supplies ${name}'s runs: a commit that passes there is checked here, and each lands with a run of its own`, { timeout: 60_000 }, async t => {
    const runs: Array<{ readonly repo: string; readonly ref: string | undefined; readonly revision: string }> = [];
    let red: string | undefined;
    const s = await setup({ checks: async ({ params }) => {
      const repo = new URL(params.repository).pathname.slice(1, -".git".length);
      runs.push({ repo, ref: params.ref, revision: params.revision });
      return !(repo === name && params.revision === red);
    } });
    t.after(s.close);
    const remote = (repo: string) => s.remote.replace("/app.git", `/${repo}.git`);
    const push = (repo: string, ref: string) => s.run(s.work, ["push", remote(repo), `HEAD:refs/heads/${ref}`]);
    const main = async (repo: string) => (await s.run(s.work, ["ls-remote", remote(repo), "refs/heads/main"])).output.match(/^[0-9a-f]{40}(?=\trefs\/heads\/main$)/m)?.[0];
    const first = s.commit("first");
    for (const repo of [other, name]) {
      const landed = await push(repo, "main");
      assert.equal(landed.status, 0, landed.output);
      assert.equal(await main(repo), first);
    }
    const settled = async () => { for (let i = 0; i < 100 && runs.filter(run => run.ref === "refs/heads/main").length < 2; i++) await new Promise(resolve => setTimeout(resolve, 20)); };
    await settled();
    assert.deepEqual(runs.filter(run => run.ref === "refs/heads/main").map(run => run.repo).sort(), [name, other].sort(), "each repository's main has a landed run of its own");
    red = s.commit("X");
    for (const ref of ["x", "main"]) assert.equal((await push(other, ref)).status, 0, `X passes in ${other}`);
    const landing = await push(name, "main");
    assert.notEqual(landing.status, 0, landing.output);
    assert.match(landing.output, /\[remote rejected\]/);
    assert.equal(await main(name), first, "main never moved to X");
    assert.equal(runs.filter(run => run.repo === name && run.revision === red).length, 1, "X's own check ran");
  });

  test(`repository ${other} never supplies ${name}'s runs: a commit that passes there, pushed straight to ${name}'s storage, is taken off main and gets a queue run of its own`, { timeout: 60_000 }, async t => {
    const runs: Array<{ readonly repo: string; readonly ref: string | undefined; readonly revision: string }> = [];
    const s = await setup({ checks: async ({ params }) => {
      runs.push({ repo: basename(params.repository, ".git"), ref: params.ref, revision: params.revision });
      return true;
    } });
    t.after(s.close);
    const push = (repo: string, ref: string) => s.run(s.work, ["push", s.hostRemote(repo), `HEAD:refs/heads/${ref}`]);
    const first = s.commit("first");
    for (const repo of [other, name]) assert.equal((await push(repo, "main")).status, 0);
    const x = s.commit("X");
    for (const ref of ["x", "main"]) assert.equal((await push(other, ref)).status, 0, `X passes in ${other}`);
    // Storage moves main first and says so later: the event is all the host gets.
    const storage = join(s.dir, "storage", `${name}.git`);
    git(s.work, "push", "--quiet", storage, `${x}:refs/heads/main`);
    const values = new Map<string, unknown>();
    const key = (...parts: ReadonlyArray<string>) => JSON.stringify(parts);
    const index: RunIndex = {
      runFor: async (repo, commit) => values.get(key("run", repo, commit)) as string | undefined,
      setRunFor: async (repo, commit, id) => { values.set(key("run", repo, commit), id); },
      recordHostMove: async (...move) => { values.set(key("move", ...move), true); },
      forgetHostMove: async (...move) => { values.delete(key("move", ...move)); },
      takeHostMove: async (...move) => values.delete(key("move", ...move)),
      setPendingMerge: async (repo, revision, merge) => { values.set(key("pending", repo, revision), merge); },
      pendingMerge: async (repo, revision) => values.get(key("pending", repo, revision)) as PendingMerge | undefined,
      landed: async (...commit) => values.get(key("landed", ...commit)) === true,
      setLanded: async (...commit) => { values.set(key("landed", ...commit), true); },
    };
    // The dispatch takes only Artifacts' own URLs: the same storage, by the name it has live.
    const live = `https://${"0".repeat(32)}.artifacts.cloudflare.net/git/acme-ci/`, local = s.repository.replace(/app\.git$/, "");
    const send = globalThis.fetch;
    t.mock.method(globalThis, "fetch", (url: string, init: RequestInit) => send(url.replace(live, local), init));
    const environment = { ...s.environment, ARTIFACTS: { get: async (repo: string) => ({ ...await s.environment.ARTIFACTS.get(repo),
      info: async () => ({ remote: `${live}${repo}.git`, defaultBranch: "main" }) }) } as unknown as Artifacts };
    const result = await dispatchArtifactsPush({ type: "cf.artifacts.repo.pushed", source: { namespace: "acme-ci", repoName: name },
      payload: { ref: "refs/heads/main", before: first, after: x } }, environment, s.workflow, index);
    assert.equal(git(storage, "rev-parse", "refs/heads/main"), first, "main is back at its last checked commit");
    assert.ok("instanceId" in result && result.started, JSON.stringify(result));
    assert.deepEqual(runs.filter(run => run.repo === name && run.revision === x).map(run => run.ref), [queueRef("main", x)], "X's only run is its own, for the queue");
    assert.equal(await index.landed!(name, "main", x), false, "X never counts as landed");
  });
}
