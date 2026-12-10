import assert from "node:assert/strict";
import test from "node:test";
import { dispatchArtifactsPush, passedRunKey, startArtifactsRun, type RunIndex } from "./artifacts-push.ts";

const sha = "1dd88c0bdc41ff058d736bbeb104619ff7dcfbd5";
const remote = "https://0db135ec469e2f216fcea26426f29755.artifacts.cloudflare.net/git/acme-ci/walkthrough.git";

// The payload a Workflow `events` subscription delivers (recorded live): no `metadata`.
const event = (overrides: Record<string, unknown> = {}) => ({
  id: "0d69eb48-5d74-4124-b714-378199da9157",
  type: "cf.artifacts.repo.pushed",
  source: { namespace: "acme-ci", repoName: "walkthrough" },
  payload: { ref: "refs/heads/main", before: "0".repeat(40), after: sha, commits: [] },
  ...overrides,
});

const fixture = () => {
  const created = new Map<string, unknown>();
  const workflow = {
    create: async ({ id, params }: { id: string; params: unknown }) => {
      if (created.has(id)) throw Error("instance.already_exists");
      created.set(id, params);
    },
    get: async (id: string) => { if (!created.has(id)) throw Error("not found"); return {}; },
  } as unknown as Workflow<never>;
  // `log` only answers the short branch name, like the live binding did.
  const ARTIFACTS = {
    get: async () => ({
      info: async () => ({ remote }),
      log: async ({ ref }: { ref: string }) => ref === "main" ? [{ hash: sha }] : [],
      [Symbol.dispose]() {},
    }),
  } as unknown as Artifacts;
  return { created, workflow, environment: { ARTIFACTS, EFFECT_CI_ARTIFACTS_NAMESPACE: "acme-ci" } };
};

test("a push event starts its commit's run once; the CLI start and redelivery reuse it", async () => {
  const { created, workflow, environment } = fixture();
  assert.deepEqual(await dispatchArtifactsPush(event(), environment, workflow),
    { instanceId: `artifacts-walkthrough-${sha}`, started: true });
  assert.deepEqual(created.get(`artifacts-walkthrough-${sha}`),
    { trigger: "remote", repository: remote, ref: "refs/heads/main", revision: sha });
  assert.deepEqual(await dispatchArtifactsPush(event(), environment, workflow),
    { instanceId: `artifacts-walkthrough-${sha}`, started: false });
  const request = new Request("https://host.invalid/artifacts/runs", {
    method: "POST", headers: { authorization: "Bearer t" },
    body: JSON.stringify({ repo: "walkthrough", ref: "refs/heads/main", revision: sha }),
  });
  const response = await startArtifactsRun(request, "t", environment, workflow);
  assert.equal(response.status, 200, "the run already exists");
  assert.equal(created.size, 1);
});

test("pushes from other namespaces, internal refs and deletions start nothing", async () => {
  const { created, workflow, environment } = fixture();
  assert.ok("skipped" in await dispatchArtifactsPush(event({ source: { namespace: "other", repoName: "walkthrough" } }), environment, workflow));
  assert.ok("skipped" in await dispatchArtifactsPush(event({ payload: { ref: "refs/effect-ci/x", after: sha } }), environment, workflow));
  assert.ok("skipped" in await dispatchArtifactsPush(event({ payload: { ref: "refs/heads/main", after: "0".repeat(40) } }), environment, workflow));
  assert.equal(created.size, 0);
});

// A merge, rebase or squash makes a new commit with the branch's files.
test("a new commit with a passing run's tree is answered by that run; failures are never reused", async () => {
  const branch = sha, squash = "2".repeat(40), other = "3".repeat(40);
  const trees: Record<string, string> = { [branch]: "a".repeat(40), [squash]: "a".repeat(40), [other]: "b".repeat(40) };
  const created = new Map<string, unknown>();
  const states = new Map<string, string>();
  const workflow = {
    create: async ({ id, params }: { id: string; params: unknown }) => {
      if (created.has(id)) throw Error("instance.already_exists");
      created.set(id, params); states.set(id, "running");
    },
    get: async (id: string) => {
      if (!created.has(id)) throw Error("not found");
      const status = states.get(id);
      return { status: async () => ({ status, ...(status === "complete" ? { output: { passed: id } } : {}) }) };
    },
  } as unknown as Workflow<never>;
  const ARTIFACTS = {
    get: async () => ({
      info: async () => ({ remote }),
      log: async () => [{ hash: head }],
      readCommit: async (hash: string) => ({ hash, treeHash: trees[hash] }),
      [Symbol.dispose]() {},
    }),
  } as unknown as Artifacts;
  const environment = { ARTIFACTS, EFFECT_CI_ARTIFACTS_NAMESPACE: "acme-ci", EFFECT_CI_CLI_VERSION: "1.0.0" };
  const store = new Map<string, string>();
  const index: RunIndex = {
    runFor: async (repo, revision) => store.get(`c/${repo}/${revision}`),
    setRunFor: async (repo, revision, id) => { store.set(`c/${repo}/${revision}`, id); },
    passedRun: async (repo, key) => store.get(`t/${repo}/${key}`),
    recordPassed: async (repo, key, id) => { store.set(`t/${repo}/${key}`, id); },
  };
  let head = branch;
  const start = async (revision: string) => {
    head = revision;
    const response = await startArtifactsRun(new Request("https://host.invalid/artifacts/runs", {
      method: "POST", headers: { authorization: "Bearer t" },
      body: JSON.stringify({ repo: "walkthrough", ref: "refs/heads/main", revision }),
    }), "t", environment, workflow, index);
    return { http: response.status, ...await response.json() as { instanceId: string; reused?: boolean; output?: unknown } };
  };
  const branchRun = `artifacts-walkthrough-${branch}`;
  assert.deepEqual(await start(branch), { http: 201, instanceId: branchRun });
  // The run passes; the workflow indexes it by tree.
  states.set(branchRun, "complete");
  await index.recordPassed("walkthrough", passedRunKey(environment, trees[branch]!, "refs/heads/main"), branchRun);
  // The passing run's result comes back with the answer: nothing left to stream.
  const finished = { status: "complete", output: { passed: branchRun } };
  assert.deepEqual(await start(squash), { http: 200, instanceId: branchRun, reused: true, ...finished });
  assert.deepEqual(await start(squash), { http: 200, instanceId: branchRun, ...finished }, "the squash commit now points at it");
  // Different files run. When that run fails, pushing the commit again is a new attempt.
  const otherRun = `artifacts-walkthrough-${other}`;
  assert.deepEqual(await start(other), { http: 201, instanceId: otherRun });
  states.set(otherRun, "errored");
  const retry = await start(other);
  assert.equal(retry.http, 201);
  assert.match(retry.instanceId, new RegExp(`^${otherRun}-[a-z0-9]+$`));
  assert.deepEqual(await start(other), { http: 200, instanceId: retry.instanceId }, "the attempt is the commit's run now");
  // A different toolchain does not reuse the tree's result.
  assert.notEqual(passedRunKey({ ...environment, EFFECT_CI_CLI_VERSION: "2.0.0" }, trees[branch]!, "refs/heads/main"), passedRunKey(environment, trees[branch]!, "refs/heads/main"));
  // Nor does another ref: a workflow runs other steps there (a deploy only on main).
  assert.notEqual(passedRunKey(environment, trees[branch]!, "refs/heads/feature"), passedRunKey(environment, trees[branch]!, "refs/heads/main"));
});
