import assert from "node:assert/strict";
import test from "node:test";
import { artifactsRunId, mergeArtifactsRun, passedRunKey, updateRef, type RunIndex } from "./artifacts-push.ts";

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
      info: async () => ({ remote }),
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
  };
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
  // The branch tip passed on its own push.
  states.set(artifactsRunId("walkthrough", branchTip), "complete");
  store.set(`t/walkthrough/${passedRunKey(environment, "t1")}`, artifactsRunId("walkthrough", branchTip));
  return { refs, states, updates, merge, restore: () => { globalThis.fetch = realFetch; } };
};

test("a squash of a branch that passed lands at once: same files, nothing runs, main moves by compare-and-swap", async t => {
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
