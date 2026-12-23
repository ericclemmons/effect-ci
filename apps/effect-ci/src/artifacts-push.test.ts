import assert from "node:assert/strict";
import test from "node:test";
import { artifactsRunId, dispatchArtifactsPush, startArtifactsBranchRun, type RunIndex } from "./artifacts-push.ts";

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

test("a push event starts its commit's run once; the Git endpoint's start and redelivery reuse it", async () => {
  const { created, workflow, environment } = fixture();
  assert.deepEqual(await dispatchArtifactsPush(event(), environment, workflow),
    { instanceId: artifactsRunId("walkthrough", sha), started: true });
  assert.deepEqual(created.get(artifactsRunId("walkthrough", sha)),
    { trigger: "remote", repository: remote, ref: "refs/heads/main", revision: sha });
  assert.deepEqual(await dispatchArtifactsPush(event(), environment, workflow),
    { instanceId: artifactsRunId("walkthrough", sha), started: false });
  const again = await startArtifactsBranchRun(environment, workflow, undefined, "walkthrough", "refs/heads/main", sha);
  assert.equal(again?.started, false, "the run already exists");
  assert.equal(created.size, 1);
});

test("a push event that an earlier run doesn't answer starts one, and says which checks must run", async () => {
  const { created, workflow, environment } = fixture(), mustRun = { at: 1, checks: ["test"] };
  const answers = [{ mustRun }, { mustRun: { at: 1, checks: [] } }, { run: "earlier", commit: "b".repeat(40) }];
  assert.deepEqual(await dispatchArtifactsPush(event(), environment, workflow, undefined, async () => answers[0]), { instanceId: artifactsRunId("walkthrough", sha), started: true });
  assert.deepEqual((created.get(artifactsRunId("walkthrough", sha)) as { mustRun?: unknown }).mustRun, mustRun);
  created.clear();
  await dispatchArtifactsPush(event(), environment, workflow, undefined, async () => answers[1]);
  assert.deepEqual([...created.values()], [{ trigger: "remote", repository: remote, ref: "refs/heads/main", revision: sha }]);
  created.clear();
  assert.deepEqual(await dispatchArtifactsPush(event(), environment, workflow, undefined, async () => answers[2]), { skipped: "no check would run: earlier answers it" });
  assert.equal(created.size, 0);
});

test("pushes from other namespaces, internal refs and deletions start nothing", async () => {
  const { created, workflow, environment } = fixture();
  assert.ok("skipped" in await dispatchArtifactsPush(event({ source: { namespace: "other", repoName: "walkthrough" } }), environment, workflow));
  assert.ok("skipped" in await dispatchArtifactsPush(event({ payload: { ref: "refs/effect-ci/x", after: sha } }), environment, workflow));
  assert.ok("skipped" in await dispatchArtifactsPush(event({ payload: { ref: "refs/heads/main", after: "0".repeat(40) } }), environment, workflow));
  assert.equal(created.size, 0);
});

// A merge, rebase or squash makes a new commit with the branch's files. It still runs:
// its checks replay from receipts, and steps without one (a deploy on main) run.
test("every new commit gets its own run, even with a passing run's files; failures are never reused", async () => {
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
  };
  let head = branch;
  const start = async (revision: string) => {
    head = revision;
    const run = (await startArtifactsBranchRun(environment, workflow, index, "walkthrough", "refs/heads/main", revision))!;
    return { http: run.started ? 201 : 200, instanceId: run.instanceId,
      ...("output" in run && run.output !== undefined ? { status: "complete", output: run.output } : {}) };
  };
  const branchRun = artifactsRunId("walkthrough", branch);
  assert.deepEqual(await start(branch), { http: 201, instanceId: branchRun });
  states.set(branchRun, "complete");
  // The passing run's result comes back with the answer: nothing left to stream.
  assert.deepEqual(await start(branch), { http: 200, instanceId: branchRun, status: "complete", output: { passed: branchRun } });
  // The squash has the same files and still runs.
  assert.deepEqual(await start(squash), { http: 201, instanceId: artifactsRunId("walkthrough", squash) });
  // When a run fails, pushing the commit again is a new attempt.
  const otherRun = artifactsRunId("walkthrough", other);
  assert.deepEqual(await start(other), { http: 201, instanceId: otherRun });
  states.set(otherRun, "errored");
  const retry = await start(other);
  assert.equal(retry.http, 201);
  assert.match(retry.instanceId, new RegExp(`^${otherRun}-[a-z0-9]+$`));
  assert.deepEqual(await start(other), { http: 200, instanceId: retry.instanceId }, "the attempt is the commit's run now");
});

// The isolate's requests share these reads. In workerd, one that a push left behind never ends for the others.
for (const state of ["new", "already started"] as const) test(`a push leaves no read of its commit behind: its run is ${state}`, async () => {
  const revision = (state === "new" ? "8" : "9").repeat(40), runs = new Set(state === "new" ? [] : [artifactsRunId("reads", revision)]);
  let reading = 0;
  const environment = { EFFECT_CI_ARTIFACTS_NAMESPACE: "acme-ci", ARTIFACTS: { get: async () => ({ info: async () => ({ remote, defaultBranch: "main" }), log: async () => [{ hash: revision }],
    readCommit: async () => { reading++; await new Promise(resolve => setTimeout(resolve, 50)); reading--; return { treeHash: "c".repeat(40) }; }, [Symbol.dispose]() {} }) } as unknown as Artifacts };
  const workflow = { create: async ({ id }: { id: string }) => { runs.add(id); },
    get: async (id: string) => { if (!runs.has(id)) throw Error("not found"); return { status: async () => ({ status: "running" }) }; } } as unknown as Workflow<never>;
  const recorded = new Map<string, string>(), index: RunIndex = { runFor: async (_repo, key) => recorded.get(key), setRunFor: async (_repo, key, id) => { recorded.set(key, id); } };
  const pushed = { type: "cf.artifacts.repo.pushed", source: { namespace: "acme-ci", repoName: "reads" }, payload: { ref: "refs/heads/feature", after: revision } };
  const result = await dispatchArtifactsPush(pushed, environment, workflow, index);
  assert.equal("started" in result && result.started, state === "new");
  assert.equal(reading, 0);
  assert.equal(recorded.get(`tree/${"c".repeat(40)}`), state === "new" ? revision : undefined);
});
