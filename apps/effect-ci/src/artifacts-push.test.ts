import assert from "node:assert/strict";
import test from "node:test";
import { dispatchArtifactsPush, startArtifactsRun } from "./artifacts-push.ts";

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
