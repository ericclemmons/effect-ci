// LAND-1: main has the commit, but main's own run of it (the one that deploys) never starts, and nobody is told.
// A landing moves main, records it, and starts main's run; only then does the queue save that it did. Its Durable Object
// can stop in between: every update of the host restarts it. The next Object reads the old state, sees the commit on
// main, says "landed", and leaves out the rest.
// In memory, as gate-holes.test.ts. A process that died is a call that never answers; the next one has only what was saved.
import assert from "node:assert/strict";
import test from "node:test";
import * as push from "./artifacts-push.ts";
import { BranchQueue, type QueueState } from "./merge-queue.ts";

const remote = "https://0db135ec469e2f216fcea26426f29755.artifacts.cloudflare.net/git/acme-ci/demo.git";
const [A, B, C] = ["a", "b", "c"].map(x => x.repeat(40)) as [string, string, string];
const zero = "0".repeat(40);
const main = "refs/heads/main";
const parents: Record<string, string[]> = { [A]: [], [B]: [A], [C]: [B] };

type Params = { readonly ref: string; readonly revision: string; readonly queue?: { readonly base: string } };
/** The calls of a landing, in order. */
type Point = "main moved" | "landing recorded" | "main's run announced" | "main's run asked for";

const host = () => {
  const refs = new Map<string, string>([[main, A]]);
  const runs = new Map<string, { params: Params; status: string }>();
  /** What the next call that comes to this point does, once: the process dies there, or the call fails. */
  let next: { at: Point; does: "dies" | "fails"; skip: number; reached: () => void } | undefined;
  const comesTo = async <T>(at: Point, value: T): Promise<T> => {
    if (next?.at !== at || next.skip-- > 0) return value;
    const { does, reached } = next;
    next = undefined;
    reached();
    if (does === "fails") throw Error("Durable Object reset because its code was updated.");
    return new Promise<never>(() => {});
  };
  const workflow = {
    create: async ({ id, params }: { id: string; params: Params }) => { await comesTo("main's run asked for", undefined); if (runs.has(id)) throw Error("instance.already_exists"); runs.set(id, { params, status: "running" }); },
    get: async (id: string) => { const r = runs.get(id); if (!r) throw Error("instance.not_found"); return { status: async () => ({ status: r.status }) }; },
  } as unknown as Workflow<never>;
  const kv = new Map<string, unknown>();
  const index: Required<push.RunIndex> = {
    runFor: async (_r: string, key: string) => kv.get(`run:${key}`) as string | undefined,
    setRunFor: async (_r: string, key: string, id: string) => { kv.set(`run:${key}`, id); },
    recordHostMove: async (_r: string, b: string, before: string, after: string) => { kv.set(`move:${b}:${before}:${after}`, true); },
    forgetHostMove: async (_r: string, b: string, before: string, after: string) => { kv.delete(`move:${b}:${before}:${after}`); },
    takeHostMove: async (_r: string, b: string, before: string, after: string) => kv.delete(`move:${b}:${before}:${after}`),
    setPendingMerge: async () => {}, pendingMerge: async () => undefined, takePendingMerge: async () => undefined,
    landed: async (_r: string, b: string, rev: string) => kv.get(`landed:${b}:${rev}`) === true,
    setLanded: async (_r: string, b: string, rev: string) => { kv.set(`landed:${b}:${rev}`, true); await comesTo("landing recorded", undefined); },
    startPlan: async () => { await comesTo("main's run announced", undefined); },
    landedFirst: async () => false, landings: async () => [], answeredBy: async () => undefined, setAnswered: async () => {}, budgetNotice: async () => ({ lines: [] }),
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
  globalThis.fetch = (async (_url: string, init: RequestInit) => {
    const [before, after, ref] = new TextDecoder().decode(init.body as Uint8Array).slice(4).split("\0")[0]!.split(" ") as [string, string, string];
    const ok = (refs.get(ref) ?? zero) === before;
    if (ok) { if (after === zero) refs.delete(ref); else refs.set(ref, after); }
    const answer = new Response(ok ? `unpack ok\nok ${ref}\n` : `unpack ok\nng ${ref} stale ref\n`);
    return ok && ref === main ? comesTo("main moved", answer) : answer;
  }) as typeof fetch;
  const environment = { ARTIFACTS, EFFECT_CI_ARTIFACTS_NAMESPACE: "acme-ci" };
  let saved: string | undefined;
  const h = { refs, runs, index, answered: undefined as push.Answered | undefined,
    /** The queue's Object as it starts: with what was saved, and nothing it remembered. */
    open: () => new BranchQueue({ environment, workflow, index, repo: "demo", branch: "main", ...(h.answered ? { answered: h.answered } : {}) },
      { load: async () => saved === undefined ? undefined : JSON.parse(saved) as QueueState, save: async state => { saved = JSON.stringify(state); } }),
    queueRun: (revision: string) => push.queueRunId("demo", "main", revision),
    complete: (id: string) => { runs.get(id)!.status = "complete"; },
    /** `work`, whose process dies (or whose call fails) at this point; `skip` times it gets past it first. */
    interrupted: async (at: Point, does: "dies" | "fails", work: () => Promise<unknown>, skip = 0) => {
      const reached = new Promise<void>(resolve => { next = { at, does, skip, reached: resolve }; });
      const ended = work().catch(() => undefined);
      await Promise.race([reached, ended]);
      if (does === "fails") await ended;
      assert.equal(next, undefined, `it came to: ${at}`);
    } };
  /** The storage's event of the host's own move, delivered late. */
  const moved = (before: string, after: string) => push.dispatchArtifactsPush({ type: "cf.artifacts.repo.pushed", source: { namespace: "acme-ci", repoName: "demo" }, payload: { ref: main, before, after } }, environment, workflow, index);
  return Object.assign(h, { moved });
};
type Host = ReturnType<typeof host>;

/** The queue's alarm, until the push is done: what its pusher hears. */
const outcome = async (queue: BranchQueue, id: string) => {
  for (let alarms = 0; alarms < 5; alarms++) {
    const { done } = await queue.poll(id, 0);
    if (done) return done;
    await queue.tick(true);
  }
  return undefined;
};
/** Each of these commits landed: main's own run of it was started, once, and may deploy; its move's event starts nothing more. */
const landedWhole = async (h: Host, before: string, ...revisions: string[]) => {
  assert.equal(h.refs.get(main), revisions.at(-1), "main has the last one");
  for (const revision of revisions) {
    assert.ok(h.runs.has(push.landedRunId("demo", "main", revision)), `main's own run of ${revision[0]} was started`);
    assert.equal(await h.index.landed("demo", "main", revision), true, `${revision[0]} is recorded as landed, so its run may deploy`);
  }
  const started = h.runs.size;
  for (const [at, revision] of revisions.entries()) await h.moved(revisions[at - 1] ?? before, revision);
  assert.equal(h.runs.size, started, "the events of the host's own moves start nothing more");
};

for (const at of ["main moved", "landing recorded", "main's run announced"] as const) test(`LAND-1: the queue's Object restarts right after: ${at}`, async () => {
  const h = host(), queue = h.open(), { id } = await queue.enqueue({ before: A, after: B });
  h.complete(h.queueRun(B));
  await h.interrupted(at, "dies", () => queue.tick(true));
  assert.equal(h.refs.get(main), B, "main has it");
  const next = h.open();
  assert.deepEqual(await outcome(next, id), { landed: B });
  await landedWhole(h, A, B);
});

for (const [which, skip] of [["first", 0], ["second", 1]] as const) test(`LAND-1: two land in one pass, and the Object restarts right after the ${which} one moved main`, async () => {
  const h = host(), queue = h.open(), one = await queue.enqueue({ before: A, after: B }), two = await queue.enqueue({ before: B, after: C });
  h.complete(h.queueRun(B)); h.complete(h.queueRun(C));
  await h.interrupted("main moved", "dies", () => queue.tick(true), skip);
  const next = h.open();
  assert.deepEqual(await outcome(next, two.id), { landed: C });
  assert.deepEqual(await outcome(next, one.id), { landed: B });
  await landedWhole(h, A, B, C);
});

test("LAND-1: the first push, which creates main", async () => {
  const h = host();
  h.refs.delete(main);
  const queue = h.open(), { id } = await queue.enqueue({ before: zero, after: A });
  h.complete(h.queueRun(A));
  await h.interrupted("main moved", "dies", () => queue.tick(true));
  assert.deepEqual(await outcome(h.open(), id), { landed: A });
  await landedWhole(h, zero, A);
});

test("LAND-1: the Object goes on, but the landing couldn't be recorded: the host's own Object restarted", async () => {
  const h = host(), queue = h.open(), { id } = await queue.enqueue({ before: A, after: B });
  h.complete(h.queueRun(B));
  await h.interrupted("landing recorded", "fails", () => queue.tick(true));
  assert.deepEqual(await outcome(queue, id), { landed: B });
  await landedWhole(h, A, B);
});

// A run says itself that it passed, and the queue lands it at once. Its instance reads complete only seconds later, and the
// next Object never heard that word: "still running" says nothing about a commit that main has already.
test("LAND-2: the restarted Object can't ask its run: that one doesn't read complete yet", async () => {
  const h = host(), queue = h.open(), { id } = await queue.enqueue({ before: A, after: B });
  queue.passed(h.queueRun(B));
  await h.interrupted("main moved", "dies", () => queue.tick(true));
  const next = h.open();
  await next.tick(true);
  h.complete(h.queueRun(B));
  assert.deepEqual(await outcome(next, id), { landed: B });
  await landedWhole(h, A, B);
});

// A green branch's commit lands in the pass that queued it, so nothing of that landing was saved before main moved.
test("LAND-3: no check had to run in the queue, an earlier run answers it; main's own run still deploys", async () => {
  const h = host();
  h.answered = async ({ queue }) => queue ? { run: "earlier", commit: A } as push.AnsweredBy : undefined;
  await h.interrupted("main moved", "dies", () => h.open().enqueue({ before: A, after: B }));
  assert.equal(h.refs.get(main), B, "main has it");
  const next = h.open();
  await next.tick(true);
  await landedWhole(h, A, B);
  // Pushed again, as its first push heard nothing.
  assert.deepEqual(await outcome(next, (await next.enqueue({ before: A, after: B })).id), { landed: B });
});

test("LAND-4: main's own run couldn't be started: the next pass tries again", async () => {
  const h = host(), queue = h.open(), { id } = await queue.enqueue({ before: A, after: B });
  h.complete(h.queueRun(B));
  await h.interrupted("main's run asked for", "fails", () => queue.tick(true));
  assert.deepEqual(await outcome(queue, id), { landed: B });
  await landedWhole(h, A, B);
});

test("LAND-5: what was right stays: a commit main already had starts nothing, and one that passed lands nothing once main went elsewhere", async () => {
  const had = host(), again = had.open(), pushed = await again.enqueue({ before: A, after: A });
  assert.deepEqual(await outcome(again, pushed.id), { landed: A });
  assert.equal(had.runs.size, 0);
  const h = host(), queue = h.open(), { id } = await queue.enqueue({ before: A, after: B }), D = "d".repeat(40);
  parents[D] = [A];
  queue.passed(h.queueRun(B));
  h.refs.set(main, D);
  await queue.tick(true).catch(() => undefined);
  assert.equal(h.refs.get(main), D);
  assert.equal(h.runs.has(push.landedRunId("demo", "main", B)), false);
  assert.equal(await h.index.landed("demo", "main", B), false, id);
});
