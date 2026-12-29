// The link on a push whose checks were all reused opens the run those passes ran in: never the branch's last run,
// or the queue's of other files. Played on the host's real code (../models/reuse/world.ts).
import assert from "node:assert/strict";
import test from "node:test";
import { startArtifactsBranchRun, startLandedRun, startQueueRun, type AnsweredBy } from "./artifacts-push.ts";
import { host } from "../models/reuse/world.ts";

const world = () => {
  const at = host({ shared: true, sandbox: plan => plan });
  const answer = (result: unknown) => (assert.ok(typeof result === "object" && result !== null && "answered" in result, "answered with no run"), (result as { readonly answered: AnsweredBy }).answered);
  const made = async (start: Promise<object | undefined>) => { const before = at.created.length, result = await start; assert.ok(result); return "answered" in result ? result : at.execute(at.created.slice(before)[0]!).then(() => at.created.slice(before)[0]!.id); };
  const runsOf = (revision: string) => at.created.filter(({ params }) => params.revision === revision).map(({ id }) => id);
  return { ...at, answer, runsOf,
    push: (revision: string) => made(startArtifactsBranchRun(at.environment, at.workflow, at.index, "app", "refs/heads/ada", revision, at.answered)),
    queued: (revision: string) => made(startQueueRun(at.environment, at.workflow, at.index, "app", "main", revision, at.answered)),
    landed: async (revision: string) => { await at.index.setLanded("app", "main", revision); return made(startLandedRun(at.environment, at.workflow, at.index, "app", "main", revision, at.answered)); } };
};

test("a branch changed and changed back links to the run of the first push, not the branch's last run", async () => {
  const { commit, push, queued, landed, answer, runsOf } = world();
  const base = commit({ "app.txt": "v0" });
  await queued(base); await landed(base);
  const a = commit({ "app.txt": "v2" }), b = commit({ "app.txt": "v3" }), back = commit({ "app.txt": "v2" });
  const first = await push(a), last = await push(b);
  assert.equal(typeof first, "string"); assert.equal(typeof last, "string");
  const said = answer(await push(back));
  assert.ok(said.reused?.length, "its checks were reused");
  assert.deepEqual(said.reused!.map(({ commit }) => commit), said.reused!.map(() => a), "the reused lines stay as they are");
  assert.equal(said.link, first, `links to ${a.slice(0, 7)}'s run`);
  assert.notEqual(said.link, last);
  void runsOf;
});

test("main A, B, A: the queue's answer for A again links to a run of A, never to B's", async () => {
  const { commit, queued, landed, answer, runsOf } = world();
  const base = commit({ "app.txt": "v0" });
  await queued(base); await landed(base);
  const a = commit({ "app.txt": "v1" }), b = commit({ "app.txt": "v2" }), again = commit({ "app.txt": "v1" });
  await queued(a); await landed(a); await queued(b); await landed(b);
  const inQueue = answer(await queued(again));
  assert.ok(inQueue.reused?.length);
  assert.ok(runsOf(a).includes(inQueue.link!), `${inQueue.link} is a run of ${a.slice(0, 7)}: ${runsOf(a)}`);
  assert.ok(!runsOf(b).includes(inQueue.link!));
  const onMain = await landed(again);
  if (typeof onMain !== "string") assert.ok(!runsOf(b).includes(answer(onMain).link ?? ""), "main's answer never links to B's run");
});

test("no link when the run those passes ran in is gone", async () => {
  const { commit, push, queued, landed, answer, status } = world();
  const base = commit({ "app.txt": "v0" });
  await queued(base); await landed(base);
  const first = await push(commit({ "app.txt": "v2" }));
  await push(commit({ "app.txt": "v3" }));
  status.delete(first as string);
  const said = answer(await push(commit({ "app.txt": "v2" })));
  assert.ok(said.reused?.length);
  assert.equal(said.link, undefined);
});
