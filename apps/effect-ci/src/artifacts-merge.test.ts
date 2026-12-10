import assert from "node:assert/strict";
import test from "node:test";
import { artifactsRunId, candidateRef, dispatchArtifactsPush, landPendingMerge, mergeArtifactsRun, passedRunKey, updateRef, type PendingMerge, type RunIndex } from "./artifacts-push.ts";

const remote = "https://0db135ec469e2f216fcea26426f29755.artifacts.cloudflare.net/git/acme-ci/walkthrough.git";
const zero = "0".repeat(40);
const base = "b".repeat(40);
const branchTip = "1".repeat(40); // a branch commit on top of main that already passed
const squash = "2".repeat(40); // a squash of it: new commit, same files
const fresh = "3".repeat(40); // a commit nothing has checked
const broken = "4".repeat(40);
const stray = "5".repeat(40); // not on top of main

// A repository whose main is at `base`, and a host that remembers runs. Ref
// updates go through Artifacts' receive-pack, as recorded live (see updateRef).
const host = () => {
  const commits: Record<string, { parents: string[]; treeHash: string }> = {
    [base]: { parents: [], treeHash: "t0" }, [branchTip]: { parents: [base], treeHash: "t1" },
    [squash]: { parents: [base], treeHash: "t1" }, [fresh]: { parents: [base], treeHash: "t2" },
    [broken]: { parents: [base], treeHash: "t3" }, [stray]: { parents: [], treeHash: "t4" },
  };
  const refs = new Map([["refs/heads/main", base]]);
  const states = new Map<string, string>();
  const workflow = {
    create: async ({ id }: { id: string }) => { if (states.has(id)) throw Error("exists"); states.set(id, "queued"); },
    get: async (id: string) => {
      if (!states.has(id)) throw Error("not found");
      return { status: async () => ({ status: states.get(id), ...(states.get(id) === "complete" ? { output: {} } : {}) }) };
    },
  } as unknown as Workflow<never>;
  const ARTIFACTS = {
    get: async () => ({
      info: async () => ({ remote, defaultBranch: "main" }),
      log: async ({ ref }: { ref: string }) => { const hash = refs.get(ref) ?? refs.get(`refs/heads/${ref}`); return hash ? [{ hash }] : []; },
      readCommit: async (hash: string) => commits[hash] ? { hash, ...commits[hash] } : null,
      createToken: async () => ({ plaintext: "write-token" }),
      revokeToken: async () => true,
      [Symbol.dispose]() {},
    }),
  } as unknown as Artifacts;
  const store = new Map<string, string>();
  const index: RunIndex = {
    runFor: async (repo, revision) => store.get(`c/${repo}/${revision}`),
    setRunFor: async (repo, revision, id) => { store.set(`c/${repo}/${revision}`, id); },
    passedRun: async (repo, key) => store.get(`t/${repo}/${key}`),
    recordPassed: async (repo, key, id) => { store.set(`t/${repo}/${key}`, id); },
    hostMoved: async (repo, branch) => store.get(`h/${repo}/${branch}`),
    setHostMoved: async (repo, branch, revision) => { store.set(`h/${repo}/${branch}`, revision); },
    setPendingMerge: async (repo, revision, merge) => { pending.set(`${repo}/${revision}`, merge); },
    takePendingMerge: async (repo, revision) => { const merge = pending.get(`${repo}/${revision}`); pending.delete(`${repo}/${revision}`); return merge; },
  };
  const pending = new Map<string, PendingMerge>();
  const environment = { ARTIFACTS, EFFECT_CI_ARTIFACTS_NAMESPACE: "acme-ci" };
  const updates: string[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    assert.equal(url, `${remote}/git-receive-pack`);
    const command = new TextDecoder().decode((init.body as Uint8Array).slice(4)).split("\0")[0]!;
    const [before, after, ref] = command.split(" ") as [string, string, string];
    updates.push(command);
    if ((refs.get(ref) ?? zero) !== before) return new Response(`000eunpack ok\n0021ng ${ref} stale ref\n0000`);
    if (after === zero) refs.delete(ref); else refs.set(ref, after);
    return new Response(`000eunpack ok\n0017ok ${ref}\n0000`);
  }) as typeof fetch;
  const merge = async (body: Record<string, unknown>) => {
    const response = await mergeArtifactsRun(new Request("https://host.invalid/artifacts/merges", {
      method: "POST", headers: { authorization: "Bearer t" }, body: JSON.stringify({ repo: "walkthrough", branch: "main", base, ...body }),
    }), "t", environment, workflow, index);
    return { status: response.status, body: await response.json() as Record<string, unknown> };
  };
  // These files already passed as a main run (the run of the branch tip on main).
  states.set(artifactsRunId("walkthrough", branchTip), "complete");
  store.set(`t/walkthrough/${passedRunKey(environment, "t1", "refs/heads/main")}`, artifactsRunId("walkthrough", branchTip));
  // What Artifacts delivers after a plain `git push cloudflare main`.
  const push = async (after: string) => {
    const before = refs.get("refs/heads/main")!;
    refs.set("refs/heads/main", after);
    return dispatchArtifactsPush({ type: "cf.artifacts.repo.pushed", source: { namespace: "acme-ci", repoName: "walkthrough" },
      payload: { ref: "refs/heads/main", before, after } }, environment, workflow, index);
  };
  const land = (revision: string) => landPendingMerge(environment, index, "walkthrough", revision);
  return { refs, states, store, environment, updates, merge, push, land, restore: () => { globalThis.fetch = realFetch; } };
};

test("a commit whose files already passed on main lands at once: nothing runs, main moves by compare-and-swap", async t => {
  const { refs, states, updates, merge, restore } = host();
  t.after(restore);
  const answer = await merge({ revision: squash });
  assert.equal(answer.status, 200);
  assert.deepEqual(answer.body, { merged: true, branch: "main", revision: squash, instanceId: artifactsRunId("walkthrough", branchTip), reused: true });
  assert.equal(refs.get("refs/heads/main"), squash);
  assert.equal(updates[0], `${base} ${squash} refs/heads/main`);
  assert.equal(states.has(artifactsRunId("walkthrough", squash)), false, "no run started");
});

test("an unchecked commit waits for its run; main moves only after it passes", async t => {
  const { refs, states, merge, restore } = host();
  t.after(restore);
  const first = await merge({ revision: fresh });
  assert.equal(first.status, 202);
  assert.equal(first.body.instanceId, artifactsRunId("walkthrough", fresh));
  assert.equal(refs.get("refs/heads/main"), base, "main has not moved while the run is going");
  assert.equal((await merge({ revision: fresh, instanceId: first.body.instanceId })).status, 202);
  states.set(first.body.instanceId as string, "complete");
  const second = await merge({ revision: fresh, instanceId: first.body.instanceId });
  assert.equal(second.status, 200);
  assert.equal(refs.get("refs/heads/main"), fresh);
});

test("a failed run never moves main", async t => {
  const { refs, states, merge, restore } = host();
  t.after(restore);
  const first = await merge({ revision: broken });
  states.set(first.body.instanceId as string, "errored");
  const second = await merge({ revision: broken, instanceId: first.body.instanceId });
  assert.equal(second.status, 422);
  assert.equal(refs.get("refs/heads/main"), base);
});

test("main moved, or the commit is not on top of it: rebase first", async t => {
  const { refs, merge, restore } = host();
  t.after(restore);
  assert.deepEqual(await merge({ revision: squash, base: fresh }), { status: 409, body: { error: "moved", branch: "main", head: base } });
  assert.equal((await merge({ revision: stray })).body.error, "not-fast-forward");
  // Another agent landed between the check and the move: Artifacts' compare-and-swap refuses.
  refs.set("refs/heads/main", fresh);
  assert.equal((await merge({ revision: squash, base: fresh })).body.error, "not-fast-forward");
  assert.equal(refs.get("refs/heads/main"), fresh);
});

test("updateRef reads Artifacts' report: ok, or the reason it refused", async () => {
  const report = (text: string) => (async () => new Response(text)) as unknown as typeof fetch;
  assert.equal(await updateRef(remote, "t", "refs/heads/main", base, squash, report("000eunpack ok\n0017ok refs/heads/main\n0000")), "ok");
  assert.equal(await updateRef(remote, "t", "refs/heads/main", base, squash, report("000eunpack ok\n0021ng refs/heads/main stale ref\n0000")), "stale ref");
});

test("a plain git push of an unchecked commit to main is taken back, then lands when its run passes", async t => {
  const { refs, states, push, land, restore } = host();
  t.after(restore);
  const dispatched = await push(fresh);
  assert.equal(refs.get("refs/heads/main"), base, "main is back where it was");
  assert.equal(refs.get(candidateRef(fresh)), fresh, "the commit waits on its candidate ref");
  assert.deepEqual(dispatched, { instanceId: artifactsRunId("walkthrough", fresh), started: true, gated: true });
  // The host's own move delivers an event too: it passes through.
  assert.equal("gated" in await push(base), false);
  states.set(artifactsRunId("walkthrough", fresh), "complete");
  assert.equal((await land(fresh))?.moved, "ok");
  assert.equal(refs.get("refs/heads/main"), fresh);
  assert.equal(refs.has(candidateRef(fresh)), false);
});

test("a plain git push whose files already passed stays on main; a failing one never lands", async t => {
  const { refs, states, push, restore } = host();
  t.after(restore);
  assert.equal("gated" in await push(squash), false);
  assert.equal(refs.get("refs/heads/main"), squash);
  refs.set("refs/heads/main", base);
  await push(broken);
  assert.equal(refs.get("refs/heads/main"), base);
  states.set(artifactsRunId("walkthrough", broken), "errored");
  // landPendingMerge runs only after a passing run; a failed run never reaches it.
  assert.equal(refs.get("refs/heads/main"), base);
});

test("a squash of a branch that passed only on its branch gets its own main run", async t => {
  const { refs, states, store, environment, merge, restore } = host();
  t.after(restore);
  // The same files (t2) passed on refs/heads/feature only.
  states.set("artifacts-walkthrough-feature-run", "complete");
  store.set(`t/walkthrough/${passedRunKey(environment, "t2", "refs/heads/feature")}`, "artifacts-walkthrough-feature-run");
  // Main runs its own steps (a deploy only on main); its reuse checks replay from receipts.
  const answer = await merge({ revision: fresh });
  assert.equal(answer.body.instanceId, artifactsRunId("walkthrough", fresh));
  assert.equal(answer.status, 202);
  assert.equal(answer.body.reused, undefined);
  assert.equal(refs.get("refs/heads/main"), base);
});
