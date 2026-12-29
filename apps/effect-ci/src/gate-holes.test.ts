// What ../domain/landing doesn't tell of the queue and of pushes around the host: runs of another kind, a budget that's used, a run that's gone.
// Everything is in memory: Artifacts' refs and the Workflow's runs are Maps, and `fetch` is a receive-pack stub that only does the ref compare-and-swap.
import assert from "node:assert/strict";
import test from "node:test";
import * as push from "./artifacts-push.ts";
import { BranchQueue } from "./merge-queue.ts";

const remote = "https://0db135ec469e2f216fcea26426f29755.artifacts.cloudflare.net/git/acme-ci/demo.git";
const [A, B, C] = ["a", "b", "c"].map(x => x.repeat(40)) as [string, string, string];
const zero = "0".repeat(40);
const main = "refs/heads/main";
const parents: Record<string, string[]> = { [A]: [], [B]: [A], [C]: [B] };

type Params = { readonly ref: string; readonly revision: string; readonly queue?: { readonly base: string } };

const host = () => {
  const refs = new Map<string, string>([[main, A]]);
  const runs = new Map<string, { params: Params; status: string }>();
  const workflow = {
    create: async ({ id, params }: { id: string; params: Params }) => { if (runs.has(id)) throw Error("instance.already_exists"); runs.set(id, { params, status: "running" }); },
    get: async (id: string) => { const r = runs.get(id); if (!r) throw Error("not found"); return { status: async () => ({ status: r.status }) }; },
  } as unknown as Workflow<never>;
  const kv = new Map<string, unknown>();
  // Every RunIndex method the Durable Object store (host-object.ts) has.
  const index: Required<push.RunIndex> = {
    runFor: async (_r: string, key: string) => kv.get(`run:${key}`) as string | undefined,
    setRunFor: async (_r: string, key: string, id: string) => { kv.set(`run:${key}`, id); },
    recordHostMove: async (_r: string, b: string, before: string, after: string) => { kv.set(`move:${b}:${before}:${after}`, true); },
    forgetHostMove: async (_r: string, b: string, before: string, after: string) => { kv.delete(`move:${b}:${before}:${after}`); },
    takeHostMove: async (_r: string, b: string, before: string, after: string) => kv.delete(`move:${b}:${before}:${after}`),
    setPendingMerge: async (_r: string, rev: string, m: unknown) => { kv.set(`pending:${rev}`, m); },
    pendingMerge: async (_r: string, rev: string) => kv.get(`pending:${rev}`) as push.PendingMerge | undefined,
    takePendingMerge: async (_r: string, rev: string) => { const m = kv.get(`pending:${rev}`); kv.delete(`pending:${rev}`); return m as push.PendingMerge | undefined; },
    landed: async (_r: string, b: string, rev: string) => kv.get(`landed:${b}:${rev}`) === true,
    setLanded: async (_r: string, b: string, rev: string) => { kv.set(`landed:${b}:${rev}`, true); }, landedFirst: async () => false, landings: async () => [], answeredBy: async () => undefined, setAnswered: async () => {}, startPlan: async () => {}, budgetNotice: async () => ({ lines: [] }),
  };
  const ARTIFACTS = {
    get: async () => ({
      info: async () => ({ remote, defaultBranch: "main" }),
      log: async ({ ref }: { ref: string }) => { const h = refs.get(ref.startsWith("refs/") ? ref : `refs/heads/${ref}`); return h ? [{ hash: h }] : []; },
      readCommit: async (hash: string) => (hash in parents ? { hash, parents: parents[hash], treeHash: hash } : null),
      createToken: async () => ({ plaintext: "local-only" }),
      [Symbol.dispose]() {},
    }),
  } as unknown as Artifacts;
  // receive-pack stub: "<before> <after> <ref>\0..." → CAS on `refs`.
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    assert.ok(String(url).startsWith(remote), "only the in-memory remote is reached");
    const text = new TextDecoder().decode(init.body as Uint8Array);
    const [before, after, ref] = text.slice(4).split("\0")[0]!.split(" ") as [string, string, string];
    const current = refs.get(ref) ?? zero;
    const ok = current === before;
    if (ok) { if (after === zero) refs.delete(ref); else refs.set(ref, after); }
    return new Response(ok ? `unpack ok\nok ${ref}\n` : `unpack ok\nng ${ref} stale ref\n`);
  }) as typeof fetch;
  const environment = { ARTIFACTS, EFFECT_CI_ARTIFACTS_NAMESPACE: "acme-ci" };
  const event = (ref: string, before: string, after: string) =>
    ({ type: "cf.artifacts.repo.pushed", source: { namespace: "acme-ci", repoName: "demo" }, payload: { ref, before, after } });
  /** A raw `git push` straight to Artifacts: the ref moves, the event is delivered later. */
  const rawPush = (after: string) => { const before = refs.get(main)!; refs.set(main, after); return event(main, before, after); };
  const dispatch = (body: unknown) => push.dispatchArtifactsPush(body, environment, workflow, index);
  const runsOf = (revision: string) => [...runs.entries()].filter(([, run]) => run.params.revision === revision);
  const finish = (id: string, status = "complete") => { runs.get(id)!.status = status; };
  /** What EffectCIWorkflow.run does after a run passes. */
  const passed = async (id: string) => {
    finish(id);
    const { params } = runs.get(id)!;
    return push.landPendingMerge(environment, index, "demo", params.revision, workflow, params);
  };
  return { refs, runs, workflow, index, environment, event, rawPush, dispatch, runsOf, finish, passed };
};

test("F2: the merge queue lands only on a MergeQueue run of the candidate, not on a reused feature run", async () => {
  const h = host();
  h.refs.set("refs/heads/feature", B);
  const feature = await push.startArtifactsBranchRun(h.environment, h.workflow, h.index, "demo", "refs/heads/feature", B);
  h.finish(feature!.instanceId);
  let saved: any;
  const queue = new BranchQueue({ environment: h.environment as never, workflow: h.workflow, index: h.index, repo: "demo", branch: "main" },
    { load: async () => saved, save: async (state: any) => { saved = state; } });
  const { id } = await queue.enqueue({ before: A, after: B });
  await queue.tick(true);
  assert.equal(h.refs.get(main), A, "B waits for its own MergeQueue run");
  const queueRuns = h.runsOf(B).filter(([, run]) => run.params.queue);
  assert.equal(queueRuns.length, 1, "B gets a MergeQueue run");
  h.finish(queueRuns[0]![0]);
  await queue.tick(true);
  const status = await queue.poll(id, 0);
  assert.deepEqual(status.done, { landed: B });
  assert.equal(h.runs.get(status.runId!)!.params.queue?.base, "main", "the run that gated B is its MergeQueue run");
});

test("F2: a pending raw push lands only when its MergeQueue run passes, not when another run of the commit does", async () => {
  const h = host();
  await h.dispatch(h.rawPush(B));
  assert.equal(h.refs.get(main), A);
  h.refs.set("refs/heads/feature", B);
  const feature = await push.startArtifactsBranchRun(h.environment, h.workflow, h.index, "demo", "refs/heads/feature", B);
  assert.notEqual(feature!.instanceId, h.runsOf(B).find(([, run]) => run.params.queue)![0], "the feature push gets its own run");
  assert.equal(await h.passed(feature!.instanceId), null, "a feature run does not land the pending push");
  assert.equal(h.refs.get(main), A);
  await h.passed(h.runsOf(B).find(([, run]) => run.params.queue)![0]);
  assert.equal(h.refs.get(main), B);
});

test("F2: a raw push of a commit that passed only on a feature branch is still taken back and gated", async () => {
  const h = host();
  h.refs.set("refs/heads/feature", B);
  const feature = await push.startArtifactsBranchRun(h.environment, h.workflow, h.index, "demo", "refs/heads/feature", B);
  h.finish(feature!.instanceId);
  await h.dispatch(h.rawPush(B));
  assert.equal(h.refs.get(main), A);
  assert.equal(h.runsOf(B).filter(([, run]) => run.params.queue).length, 1);
});

test("a raw push to main once the budget is used: still taken back, and no run starts until it is pushed again", async () => {
  const h = host();
  let refused: string | undefined = "this month's $50 budget is used";
  h.index.budgetNotice = async () => ({ ...(refused ? { refused } : {}), lines: [] });
  assert.deepEqual(await h.dispatch(h.rawPush(B)), { skipped: refused });
  assert.equal(h.refs.get(main), A);
  assert.equal(h.runs.size, 0);
  assert.deepEqual(await h.dispatch(h.event("refs/heads/feature", zero, B)), { skipped: refused });
  assert.equal(h.runs.size, 0);
  refused = undefined;
  await h.dispatch(h.rawPush(B));
  assert.deepEqual(h.runsOf(B).map(([, run]) => run.params.queue), [{ base: "main" }]);
  assert.equal(h.refs.get(main), A, "and lands only once that run passed");
});

test("POST /runs: another host's repository runs, without a token", async () => {
  const h = host();
  assert.equal(await push.remoteRunAllowed(h.environment, h.index, { repository: "https://github.com/acme/demo.git", ref: main, revision: B }), true);
});

// COST-GUARD: a run that no longer exists (retention, a deleted instance) never finishes: the
// queue kept asking about it, and kept its alarm, forever. A missing run failed.
test("a queue entry whose run is gone fails, and the queue empties", async () => {
  const h = host();
  let saved: any;
  const queue = new BranchQueue({ environment: h.environment as never, workflow: h.workflow, index: h.index, repo: "demo", branch: "main" },
    { load: async () => saved, save: async (state: any) => { saved = state; } });
  const { id } = await queue.enqueue({ before: A, after: B });
  await queue.tick(true);
  const checked = h.runsOf(B).find(([, run]) => run.params.queue)!;
  h.runs.delete(checked[0]);
  await queue.tick(true);
  assert.equal((await queue.poll(id, 0)).done && "error" in (await queue.poll(id, 0)).done!, true);
  assert.equal(await queue.pending(), false);
});

// OVERHEAD: main's run was queued 3.6 s after its queue run ended. A run that passed says so itself,
// before its instance reads complete. Its word lands only the commit it checked.
test("a queue run's own word that it passed lands its commit, and no other's", async () => {
  const h = host();
  let saved: any;
  const queue = new BranchQueue({ environment: h.environment as never, workflow: h.workflow, index: h.index, repo: "demo", branch: "main" },
    { load: async () => saved, save: async (state: any) => { saved = state; } });
  const { id } = await queue.enqueue({ before: A, after: B });
  await queue.tick(true);
  const [run] = h.runsOf(B).find(([, run]) => run.params.queue)!;
  queue.passed("another-run");
  await queue.tick(true);
  assert.equal(h.refs.get(main), A, "the run of B still runs, and said nothing");
  queue.passed(run);
  await queue.tick(true);
  assert.deepEqual((await queue.poll(id, 0)).done, { landed: B });
  assert.equal(h.refs.get(main), B);
  assert.ok(h.runsOf(B).some(([, landed]) => landed.params.ref === main && !landed.params.queue), "main's own run started");
  assert.deepEqual([...h.refs.keys()].filter(ref => ref.includes("queue")), [], "and the candidate ref is gone");
});
