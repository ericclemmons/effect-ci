import assert from "node:assert/strict";
import test from "node:test";
import { artifactsRunId, candidateRef, dispatchArtifactsPush, landPendingMerge, passedRunKey, updateRef, type PendingMerge, type RunIndex } from "./artifacts-push.ts";
import { gitEndpoint, pkt, readPkts } from "./git-endpoint.ts";

const remote = "https://0db135ec469e2f216fcea26426f29755.artifacts.cloudflare.net/git/acme-ci/walkthrough.git";
const zero = "0".repeat(40);
const base = "b".repeat(40);
const branchTip = "1".repeat(40); // a branch commit on top of main that already passed
const squash = "2".repeat(40); // a squash of it: new commit, same files
const fresh = "3".repeat(40); // a commit nothing has checked; its run passes
const broken = "4".repeat(40); // its run fails
const stray = "5".repeat(40); // not on top of main
const other = "6".repeat(40); // another agent's commit on top of main; its run passes

// A host whose repository's main is at `base`. Artifacts' Git endpoint is faked
// at the protocol level: ref updates are compare-and-swaps, as recorded live.
const host = () => {
  const commits: Record<string, { parents: string[]; treeHash: string }> = {
    [base]: { parents: [], treeHash: "t0" }, [branchTip]: { parents: [base], treeHash: "t1" },
    [squash]: { parents: [base], treeHash: "t1" }, [fresh]: { parents: [base], treeHash: "t2" },
    [broken]: { parents: [base], treeHash: "t3" }, [stray]: { parents: [], treeHash: "t4" },
    [other]: { parents: [base], treeHash: "t5" },
  };
  const refs = new Map([["refs/heads/main", base]]);
  const states = new Map<string, string>();
  const created: string[] = [];
  // Runs finish as soon as they start: broken fails, everything else passes.
  const workflow = {
    create: async ({ id }: { id: string }) => {
      if (states.has(id)) throw Error("exists");
      created.push(id);
      states.set(id, id.includes(broken) ? "errored" : "complete");
    },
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
  const pending = new Map<string, PendingMerge>();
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
  const environment = { ARTIFACTS, EFFECT_CI_ARTIFACTS_NAMESPACE: "acme-ci" };
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    assert.equal(url, `${remote}/git-receive-pack`);
    const body = new Uint8Array(init.body as Uint8Array);
    const lines = readPkts(body).lines.map(line => new TextDecoder().decode(line).split("\0")[0]!.trim());
    const answers = lines.map(line => {
      const [before, after, ref] = line.split(" ") as [string, string, string];
      if ((refs.get(ref) ?? zero) !== before) return `ng ${ref} stale ref`;
      if (after === zero) refs.delete(ref); else refs.set(ref, after);
      return `ok ${ref}`;
    });
    return new Response(new Blob([pkt("unpack ok\n"), ...answers.map(answer => pkt(`${answer}\n`)), new TextEncoder().encode("0000")]));
  }) as typeof fetch;
  // The branch tip passed on its own push, on a feature branch.
  states.set(artifactsRunId("walkthrough", branchTip), "complete");
  store.set(`t/walkthrough/${passedRunKey(environment, "t1", "refs/heads/feature")}`, artifactsRunId("walkthrough", branchTip));

  /** `git push` through the host: one ref update, side-band on. Returns what Git prints and its report. */
  const push = async (ref: string, before: string, after: string) => {
    const request = concat(pkt(`${before} ${after} ${ref}\0 report-status side-band-64k quiet object-format=sha1 agent=git/2.50\n`),
      new TextEncoder().encode("0000PACK-bytes"));
    const response = await gitEndpoint(new Request("https://host.invalid/git/walkthrough.git/git-receive-pack", { method: "POST", body: request }), {
      environment, workflow, index, runUrl: id => `https://host.invalid/runs/${id}`,
      events: async () => new Response(""),
    });
    const bytes = new Uint8Array(await response.arrayBuffer());
    const progress: string[] = [];
    let reportBytes = new Uint8Array();
    for (const line of readPkts(bytes).lines) {
      if (line[0] === 2) progress.push(...new TextDecoder().decode(line.subarray(1)).trimEnd().split("\n"));
      if (line[0] === 1) reportBytes = concat(reportBytes, line.subarray(1));
    }
    const report = readPkts(reportBytes).lines.map(line => new TextDecoder().decode(line).trimEnd());
    return { progress, report };
  };
  const dispatch = async (after: string) => {
    const before = refs.get("refs/heads/main")!;
    refs.set("refs/heads/main", after);
    return dispatchArtifactsPush({ type: "cf.artifacts.repo.pushed", source: { namespace: "acme-ci", repoName: "walkthrough" },
      payload: { ref: "refs/heads/main", before, after } }, environment, workflow, index);
  };
  return { refs, states, created, push, dispatch, environment, index, restore: () => { globalThis.fetch = realFetch; } };
};

const concat = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((size, part) => size + part.length, 0));
  parts.reduce((offset, part) => (out.set(part, offset), offset + part.length), 0);
  return out;
};

test("git push of a squash of a branch that passed: main gets its own run (checks replay there, main-only steps run), then moves", async t => {
  const { refs, created, push, restore } = host();
  t.after(restore);
  const { report } = await push("refs/heads/main", base, squash);
  assert.deepEqual(report, ["unpack ok", "ok refs/heads/main"]);
  assert.deepEqual(created, [artifactsRunId("walkthrough", squash)], "not the branch's run: main's own");
  assert.equal(refs.get("refs/heads/main"), squash);
  assert.equal(refs.has(candidateRef(squash)), false, "the candidate ref is cleaned up");
});

test("git push of an unchecked commit to main: the run decides, and Git hears why", async t => {
  const { refs, push, restore } = host();
  t.after(restore);
  const red = await push("refs/heads/main", base, broken);
  assert.match(red.report[1]!, /^ng refs\/heads\/main checks failed/);
  assert.equal(refs.get("refs/heads/main"), base, "a failing commit never reaches main");
  assert.equal(refs.has(candidateRef(broken)), false);
  const green = await push("refs/heads/main", base, fresh);
  assert.deepEqual(green.report, ["unpack ok", "ok refs/heads/main"]);
  assert.equal(refs.get("refs/heads/main"), fresh);
});

test("two pushes race for main: one lands, the other is refused, main is never wrong", async t => {
  const { refs, push, restore } = host();
  t.after(restore);
  const [a, b] = await Promise.all([push("refs/heads/main", base, fresh), push("refs/heads/main", base, other)]);
  const landed = [a, b].filter(result => result.report[1] === "ok refs/heads/main");
  assert.equal(landed.length, 1);
  const refused = [a, b].find(result => result !== landed[0])!;
  assert.match(refused.report[1]!, /^ng refs\/heads\/main main (moved|is at)/);
  assert.ok([fresh, other].includes(refs.get("refs/heads/main")!));
});

test("stale or non-fast-forward pushes and deleting main are refused before anything runs", async t => {
  const { refs, created, push, restore } = host();
  t.after(restore);
  assert.match((await push("refs/heads/main", fresh, squash)).report[1]!, /^ng refs\/heads\/main main is at bbbbbbb now/);
  assert.match((await push("refs/heads/main", base, stray)).report[1]!, /not a fast-forward/);
  assert.match((await push("refs/heads/main", base, zero)).report[1]!, /protected/);
  assert.equal(refs.get("refs/heads/main"), base);
  assert.deepEqual(created, []);
});

test("git push of a branch moves the branch at once and streams its run", async t => {
  const { refs, created, push, restore } = host();
  t.after(restore);
  const { progress, report } = await push("refs/heads/feature", zero, fresh);
  assert.deepEqual(report, ["unpack ok", "ok refs/heads/feature"]);
  assert.equal(refs.get("refs/heads/feature"), fresh);
  assert.deepEqual(created, [artifactsRunId("walkthrough", fresh)]);
  assert.ok(progress.some(line => line.includes("feature 3333333: checks passed")), progress.join("\n"));
});

test("a push straight to Artifacts' main is taken back, then lands when its run passes", async t => {
  const { refs, states, dispatch, environment, index, restore } = host();
  t.after(restore);
  states.set(artifactsRunId("walkthrough", fresh), "running");
  const dispatched = await dispatch(fresh);
  assert.equal(refs.get("refs/heads/main"), base, "main is back where it was");
  assert.equal(refs.get(candidateRef(fresh)), fresh, "the commit waits on its candidate ref");
  assert.equal("gated" in dispatched && dispatched.gated, true);
  assert.equal("gated" in await dispatch(base), false, "the host's own move passes through");
  states.set(artifactsRunId("walkthrough", fresh), "complete");
  assert.equal((await landPendingMerge(environment, index, "walkthrough", fresh))?.moved, "ok");
  assert.equal(refs.get("refs/heads/main"), fresh);
  assert.equal(refs.has(candidateRef(fresh)), false);
  // Files that passed only on a branch don't vouch for main: main runs its own steps.
  const squashed = await dispatch(squash);
  assert.equal("gated" in squashed && squashed.gated, true);
});

test("updateRef reads Artifacts' report: ok, or the reason it refused", async () => {
  const report = (text: string) => (async () => new Response(text)) as unknown as typeof fetch;
  assert.equal(await updateRef(remote, "t", "refs/heads/main", base, squash, report("000eunpack ok\n0017ok refs/heads/main\n0000")), "ok");
  assert.equal(await updateRef(remote, "t", "refs/heads/main", base, squash, report("000eunpack ok\n0021ng refs/heads/main stale ref\n0000")), "stale ref");
});
