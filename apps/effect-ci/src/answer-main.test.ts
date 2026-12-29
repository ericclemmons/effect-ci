// Landing a commit that no check would run for starts no run, in the merge queue or on main: what a run and a push do around the
// decision itself, which is in ../domain/reuse.
import assert from "node:assert/strict";
import test from "node:test";
import { BranchState } from "../../../packages/cloudflare/src/branch-supersede.ts";
import { answeredLines, artifactsRunId, queueRef, startArtifactsBranchRun, startLandedRun, startQueueRun, type Answered, type AnsweredBy } from "./artifacts-push.ts";
import { commitsChecks } from "./commit-checks.ts";
import { imageFoundation } from "./dependency-image.ts";
import { plannedSteps } from "./plan.test-support.ts";
import { answer, run, WorkspaceContainer, type Platform } from "./standalone-run.test-support.ts";
import { asksImage, host, label, main, storage, url, type Started } from "../models/reuse/world.ts";
const all = [["test"], ["ship", "smoke"]], none = ["answered", "answered"];

test("an empty commit and a README change land with no run, in the queue or on main; a file a check read runs it", async () => {
  const { commit, push, live, created, workflow, index } = host(), first = commit(), empty = commit(), readme = commit({ "README.md": "2" });
  assert.deepEqual(await push(first), all);
  const runs = created.length;
  assert.deepEqual(await push(empty), none);
  assert.deepEqual(await push(readme), none);
  assert.equal(created.length, runs);
  assert.deepEqual(await push(commit({ "README.md": "2", "smoke.txt": "2" })), ["answered", ["smoke"]], "what the queue checks didn't change");
  assert.deepEqual(await push(commit({ "README.md": "3", "smoke.txt": "2" })), none, "answered by the newest");
  assert.deepEqual(live, ["v1"]);
  const list = await commitsChecks(workflow, index, "app", [first, empty, readme], ["main"]);
  assert.deepEqual([first, empty, readme].map(id => [list[id]?.status, list[id]?.sameAs, list[id]?.checks.length]), [["passed", undefined, 1], ["passed", first, 1], ["passed", first, 1]]);
  assert.deepEqual([first, empty, readme].map(id => list[id]?.why), [undefined, `reused from ${first.slice(0, 7)}: only the commit id changed`, undefined]);
});

test("a check of main that must run, or a commit main can't be sure of, starts main's run", async t => {
  await t.test("an approval", async () => {
    const { commit, push, created } = host({ asks: true });
    assert.deepEqual(await push(commit()), all);
    const runs = created.length;
    assert.equal((await push(commit()))[0], "answered");
    assert.equal(created.length, runs + 1, "main's own run decides whether to ask");
  });
  await t.test("a commit that landed before, pushed straight to main", async () => {
    const { commit, push, landRaw } = host(), first = commit(), second = commit();
    await push(first);
    assert.deepEqual(await push(second), none);
    assert.ok(await landRaw(second));
  });
  await t.test("an older commit was shipped by hand since, and the next green run answers again", async () => {
    const { commit, push, byHand, live } = host(), first = commit(), two = { "app.txt": "v2" };
    await push(first);
    await push(commit(two));
    await byHand(first);
    assert.equal(live.at(-1), "v1");
    assert.deepEqual(await push(commit(two)), ["answered", ["ship"]], "v2 ships again");
    assert.equal(live.at(-1), "v2");
    assert.deepEqual(await push(commit(two)), none);
  });
  await t.test("one started by hand still goes", async () => {
    const { commit, push, byHand, hold, live } = host(), first = commit(), two = { "app.txt": "v2" };
    await push(first);
    const held = hold(first), late = byHand(first);
    await held.reached;
    const pushed = push(commit(two)).then(async ran => { assert.notDeepEqual(ran, none); });
    held.release();
    await Promise.all([late, pushed]);
    assert.equal(live.at(-1), "v2");
  });
});

test("a commit with other source has nothing left to run on main only when the queue ran that very commit", async () => {
  const { commit, push, land, execute } = host({ shared: true });
  assert.deepEqual(await push(commit()), [["test"], []]);
  assert.deepEqual(await push(commit({ "app.txt": "v2" })), [["test"], "answered"]);
  const made = await land(commit({ "app.txt": "v3" }));
  assert.ok(made, "the queue never ran it, and main's last pass is of other source");
  assert.deepEqual(await execute(made), ["test"]);
});

for (const shared of [true, false]) test(`right after a source change lands${shared ? ", which the queue answered for main" : ""}: an empty commit and a README change run nothing, another change runs again`, async () => {
  const { commit, push, live } = host({ shared }), rest = shared ? [] : ["ship", "smoke"], two = { "app.txt": "v2" };
  await push(commit());
  assert.deepEqual(await push(commit(two)), [["test"], shared ? "answered" : ["ship"]]);
  assert.deepEqual(await push(commit(two)), none, "an empty commit");
  assert.deepEqual(await push(commit({ ...two, "README.md": "2" })), none, "a README change");
  assert.deepEqual(await push(commit({ "app.txt": "v3" })), [["test"], shared ? "answered" : ["ship"]]);
  assert.deepEqual(await push(commit({ "app.txt": "v3" })), none);
  if (rest.length) assert.deepEqual(live, ["v1", "v2", "v3"]);
});

test("a landing main's list can't take gets a run", async () => {
  const { commit, push, created, branchFails } = host({ shared: true }), two = { "app.txt": "v2" };
  await push(commit());
  branchFails("push");
  const runs = created.length;
  assert.deepEqual(await push(commit(two)), [["test"], []], "a run, which takes the queue's pass");
  assert.equal(created.length, runs + 2);
  assert.deepEqual(await push(commit(two)), none);
});

test("main's list: a commit missing from it has everything after it, and one that landed twice hides nothing", async () => {
  const state = new BranchState(storage()), attempt = (commit: string) => ({ id: `${commit}\nkey`, run: commit, key: "key", step: "step", label: "test", commit, state: "running", countsFor: [] }) as never;
  const since = async (commit: string) => { await state.start(attempt(commit)); await state.update(`${commit}\nkey`, { state: "passed" }); return (await state.since(`${commit}\nkey`))?.commits; };
  await state.push("a"); await state.push("b");
  assert.deepEqual(await since("missing"), ["a", "b"]);
  assert.deepEqual(await since("a"), ["b"]);
  await state.push("b"); assert.deepEqual(await since("a"), ["b"], "its run started after it was answered");
  await state.push("c"); await state.push("b");
  assert.deepEqual(await since("a"), ["b", "c", "b"]);
  assert.equal(await state.head(), "c", "only forward");
});

test("main is answered by its last run started, once it is green and every other run there ended", async t => {
  await t.test("an older run didn't start yet, and ends after it", async () => {
    const { commit, push, queue, land, execute } = host(), first = commit(), two = { "app.txt": "v2" };
    await queue(first);
    const late = (await land(first))!;
    assert.deepEqual(await push(commit(two)), [["test"], ["ship", "smoke"]]);
    assert.deepEqual(await push(commit(two)), ["answered", []], "a run, though it reuses everything");
    assert.deepEqual(await execute(late), [], "its deploy is left to the newer one");
    assert.deepEqual(await push(commit(two)), ["answered", ["ship"]], "v1 ran after v2 did");
    assert.deepEqual(await push(commit(two)), none);
  });
  await t.test("a green one that a newer one followed keeps nothing", async () => {
    const { commit, push, index } = host(), first = commit();
    await push(first);
    const kept = (await index.keptPlan("app", main))!;
    await index.startPlan("app", main, "newer");
    await index.keepPlan("app", main, kept);
    assert.equal(await index.keptPlan("app", main), undefined);
  });
  await t.test("the same commit ran again, by hand", async () => {
    const { commit, push, byHand } = host(), first = commit();
    await push(first);
    assert.deepEqual(await byHand(first), ["test", "ship", "smoke"]);
    assert.deepEqual(await push(commit()), ["answered", []]);
    assert.deepEqual(await push(commit()), none);
  });
});

test("an answer says why: the commit passed on its branch or in the queue, or nothing its checks read changed", async () => {
  const { commit, push, branch, index, workflow, environment, platform } = host({ shared: true });
  const why = async (start: Promise<object | undefined>) => (await start as { answered?: { why?: string; run: string } } | undefined)?.answered;
  const answered: Answered = pushed => answer(pushed, platform());
  const ask = (revision: string) => why(startQueueRun(environment, workflow, index, "app", "main", revision, answered));
  await push(commit());
  const readme = await ask(commit({ "app.txt": "v1", "README.md": "2" }));
  assert.ok(readme && readme.why === undefined, "nothing they read changed");
  const change = commit({ "app.txt": "v2" });
  assert.deepEqual(await branch(change), ["test"]);
  const said = await ask(change);
  assert.deepEqual([said?.why, said?.run], ["already passed on feature", artifactsRunId("app", change)]);
  const squash = await ask(commit({ "app.txt": "v2" }));
  assert.deepEqual([squash?.why, squash?.run], [said?.why, said?.run], "a squash of that branch");
  await index.setLanded("app", "main", change);
  assert.equal((await why(startLandedRun(environment, workflow, index, "app", "main", change, answered)))?.why, "already passed in the queue");
});

// A change that passes, a README change on top, and the branch lands: main gets the same files, whichever way.
for (const how of ["squash", "rebase", "merge"] as const) for (const readmeFirst of [false, true]) test(`a branch landed by a ${how} runs nothing again${readmeFirst ? ", though its code came with a README change too" : ""}, and says whose pass counts`, async () => {
  const { commit, push, branch, index, workflow, environment, platform, created } = host({ shared: true }), base = commit();
  await push(base);
  const change = commit({ "app.txt": "v2", ...(readmeFirst ? { "README.md": "1.5" } : {}) }, base), files = { "app.txt": "v2", "README.md": "2" }, readme = commit(files, change);
  assert.deepEqual(await branch(change), ["test"]);
  assert.equal(await branch(readme), "answered");
  const rebased = how === "rebase" ? commit({ "app.txt": "v2" }, base) : undefined, runs = created.length;
  const landing = commit(files, ...rebased ? [rebased] : how === "merge" ? [base, readme] : [base]);
  const start = await startQueueRun(environment, workflow, index, "app", "main", landing, pushed => answer(pushed, platform())) as { answered?: { reused?: ReadonlyArray<object>; run: string; why?: string; link?: string } };
  assert.deepEqual([start.answered?.reused, start.answered?.run, start.answered?.link], [[{ check: "test", commit: change, run: artifactsRunId("app", change), why: "inputs unchanged" }], artifactsRunId("app", change), artifactsRunId("app", change)]);
  assert.equal(start.answered?.why, "already passed on feature");
  assert.equal(created.length, runs);
});
test("a queued commit whose run is still going is followed: an answer that read ahead takes nothing", async () => {
  const { commit, push, index, workflow, environment, answered, created } = host({ shared: true }), base = commit();
  await push(base);
  const again = commit({}, base), start = (answers?: Answered) => startQueueRun(environment, workflow, index, "app", "main", again, answers);
  const made = await start();
  assert.equal(made?.started, true);
  const runs = created.length;
  let ahead: ReturnType<Answered> | undefined;
  assert.deepEqual(await start((...asked) => ahead = answered(...asked)), { ...made, started: false }, "though an earlier run would answer it");
  assert.equal(await ahead, undefined);
  assert.deepEqual([created.length, await index.answeredBy(made!.instanceId)], [runs, undefined]);
});
test("a landed branch names the commit each check ran on, and says it once", async () => {
  const { commit, push, branch, index, workflow, environment, answered } = host({ shared: true, two: "smoke.txt" }), base = commit();
  await push(base);
  const both = commit({ "app.txt": "v2", "smoke.txt": "2" }, base), files = { "app.txt": "v3", "smoke.txt": "2" }, tested = commit(files, both), readme = commit({ ...files, "README.md": "2" }, tested);
  // These two start side by side, in either order.
  assert.deepEqual([[...await branch(both)].sort(), await branch(tested), await branch(readme)], [["lint", "test"], ["test"], "answered"]);
  const landing = commit({ ...files, "README.md": "2" }, base), by = async (start: Promise<object | undefined>) => (await start as { answered: AnsweredBy }).answered;
  const queued = await by(startQueueRun(environment, workflow, index, "app", "main", landing, answered));
  await index.setLanded("app", "main", landing);
  const landed = await by(startLandedRun(environment, workflow, index, "app", "main", landing, answered));
  const said = answeredLines("1234567", queued);
  assert.deepEqual([...said, ...answeredLines("1234567 on main", landed, "", said)], [
    `⚡ test: reused from ${tested.slice(0, 7)}: inputs unchanged`, `⚡ lint: reused from ${both.slice(0, 7)}: inputs unchanged`,
    "✓ 1234567: already passed on feature", "✓ 1234567 on main: already passed in the queue"]);
});
for (const outcome of ["green", "still going"] as const) test(`a scheduled run of main, ${outcome}: the next commit gets main's own run`, async () => {
  const { commit, push, byHand, hold, live } = host(), two = { "app.txt": "v2" }, first = commit(), second = commit(two);
  await push(first);
  assert.deepEqual(await push(commit()), none);
  const held = outcome === "still going" ? hold(first) : undefined;
  const late = byHand(first, { force: true, schedule: { cron: "0 3 * * *", scheduledTime: 1 } });
  await held?.reached;
  if (!held) await late;
  const next = push(commit()).then(ran => { assert.notEqual(ran[1], "answered"); });
  held?.release(); await Promise.all([late, next]);
  assert.deepEqual(await push(commit()), none, "answered again by that run");
  assert.notDeepEqual(await push(second), none);
  assert.equal(live.at(-1), "v2", live.join());
});
test("a push that needed no run gets none when Artifacts tells of it after the next push, and the queue takes that one's passes", async () => {
  const { commit, push, branch, made, told, execute, queue, created } = host({ shared: true }), three = { "app.txt": "v3", "README.md": "2" };
  await push(commit());
  const feature = commit({ "app.txt": "v2" }), readme = commit({ "app.txt": "v2", "README.md": "2" }), update = commit(three);
  assert.deepEqual(await branch(feature), ["test"]);
  assert.equal(await branch(readme), "answered");
  const next = await made(update), runs = created.length;
  const late = await told(readme, feature);
  const passes = execute(next!);
  for (const run of created.slice(runs)) await Promise.all([passes, execute(run)]);
  assert.deepEqual(await passes, ["test"]);
  assert.equal(await queue(commit(three)), "answered");
  assert.ok("skipped" in late, JSON.stringify(late));
  assert.equal(created.length, runs, "no run for a push that was answered");
});

test("a push that needed no run on one branch is asked about again on another, which may have a step of its own", async () => {
  const { commit, push, branch, told, created } = host({ shared: true }), first = commit({ "app.txt": "v2" }), readme = commit({ "app.txt": "v2", "README.md": "2" });
  await push(commit());
  await branch(first);
  assert.equal(await branch(readme), "answered");
  // Only Artifacts tells of this one.
  assert.ok("instanceId" in await told(readme, first, "release"));
  assert.equal(created.at(-1)!.params.revision, readme);
});

test("a push that needed no run on two branches gets none on either when Artifacts tells of them", async () => {
  const { commit, push, branch, told, created } = host({ shared: true }), first = commit({ "app.txt": "v2" }), readme = commit({ "app.txt": "v2", "README.md": "2" });
  await push(commit());
  for (const name of ["feature", "release"]) {
    await branch(name === "feature" ? first : commit({ "app.txt": "v2", "README.md": name }), name);
    assert.equal(await branch(readme, name), "answered");
  }
  // The next push of each is there first.
  for (const name of ["feature", "release"]) await branch(commit({ "app.txt": `v3 ${name}` }), name);
  const runs = created.length;
  for (const name of ["feature", "release"]) assert.ok("skipped" in await told(readme, first, name), name);
  assert.equal(created.length, runs);
});

test("the queue takes a branch's pass past an older push's run that came to that check later: stopped, still at it, or failed", async t => {
  const three = { "app.txt": "v3" };
  for (const what of ["stopped", "still at it", "failed"] as const) await t.test(what, async () => {
    const { commit, push, made, execute, queue, hold } = host({ shared: true }), older = commit({ "app.txt": "v2" }), newer = commit(three);
    await push(commit());
    const slow = await made(older), next = await made(newer), held = hold(older, "test");
    assert.deepEqual(await execute(next!), ["test"]);
    if (what === "failed") held.release(true);
    const late = execute(slow!);
    if (what === "still at it") await held.reached; else await late;
    assert.deepEqual(await queue(commit(three)), "answered");
    held.release();
    await late;
  });
  await t.test("its own failed", async () => {
    const { commit, push, made, execute, queue, hold } = host({ shared: true }), newer = commit(three);
    await push(commit());
    const run = await made(newer);
    hold(newer, "test").release(true);
    await execute(run!);
    assert.deepEqual(await queue(commit(three)), ["test"]);
  });
});

test("two landed at once: neither is answered by a commit that isn't right before it unless the same run answered that one", async () => {
  const { commit, push, queue, land, index, execute, live } = host(), first = commit(), a = commit(), b = commit({ "app.txt": "v2" }), c = commit();
  await push(first);
  for (const id of [a, b, c]) await queue(id);
  assert.equal(await land(a), undefined, "answered");
  await index.setLanded("app", "main", b); // its run isn't started yet
  const made = await land(c);
  assert.ok(made, "c isn't answered by the run before b");
  await execute(made);
  assert.equal(live.at(-1), "v1");
});

test("a run asks no check again that its push just asked, and runs what the push said must run", async () => {
  const { commit, branch, created, asked, execute, environment, workflow, index, answered } = host();
  await branch(commit());
  /** How often the run of a commit with another smoke.txt asks for an earlier pass, when its push said what must run that long ago. */
  const asks = async (smoke: string, change: (at: number) => number | undefined) => {
    assert.ok(await startArtifactsBranchRun(environment, workflow, index, "app", "refs/heads/feature", commit({ "smoke.txt": smoke }), answered));
    const { id, params } = created.at(-1)! as Started & { readonly params: { readonly mustRun?: { readonly at: number; readonly checks: ReadonlyArray<string> } } }, before = asked.length;
    assert.equal(params.mustRun?.checks.length, 1, "smoke, not the two that passed");
    const at = change(params.mustRun!.at);
    assert.deepEqual(await execute({ id, params: { ...params, mustRun: at === undefined ? undefined : { ...params.mustRun!, at } } as never }), ["smoke"]);
    return asked.length - before;
  };
  const again = await asks("2", () => undefined);
  assert.equal(await asks("3", at => at), again - 1);
  assert.equal(await asks("4", at => at - 60_000), again, "a check that waited a minute asks again");
});

// `test` reads app.txt. The newer push's own run hasn't started yet: a Workflow may wait seconds for that.
for (const [name, earlier] of [["it never ran", "none"], ["it passed on main", "main"], ["it passed on the branch", "branch"]] as const)
  test(`a newer push stops a check at work whose file it changed, before its own run starts: ${name}`, async () => {
    const { commit, push, branch, hold, environment, workflow, index, answered, created, status } = host({ shared: true });
    if (earlier === "main") await push(commit());
    if (earlier === "branch") assert.deepEqual(await branch(commit()), ["test"]);
    const first = commit({ "app.txt": "v2" }), held = hold(first, "test"), older = branch(first);
    await held.reached;
    const at = artifactsRunId("app", first);
    if (earlier !== "none") {
      await startArtifactsBranchRun(environment, workflow, index, "app", "refs/heads/feature", commit({ "app.txt": "v2", "README.md": "2" }), answered);
      await new Promise(resolve => setTimeout(resolve, 20));
      assert.equal(status.get(at), "running", "it read nothing of what that push changed");
    }
    const runs = created.length;
    await startArtifactsBranchRun(environment, workflow, index, "app", "refs/heads/feature", commit({ "app.txt": "v3" }), answered);
    assert.equal(created.length, runs + 1);
    // Never released: it ends only because it is stopped.
    await older;
    assert.equal(status.get(at), "errored");
  });

/** Pushes a commit to `feature`: its run, and what the push called before that run started. */
const pushAhead = async ({ platform, environment, workflow, index, created }: ReturnType<typeof host>, revision: string, free = true, makes = true) => {
  const calls: unknown[][] = [], woken: string[] = [], work: Promise<unknown>[] = [], base = platform();
  const object = (name: string, id: string) => name === "WorkspaceContainer" ? { wake: async () => { woken.push(id); }, startAhead: async (...args: unknown[]) => { calls.push(["start", id, ...args]); }, checkoutAhead: async (...args: unknown[]) => { calls.push(["checkout", id, ...args]); }, stopAhead: async () => { calls.push(["stop", id]); } }
    : name === "Host" ? { ...base.store, acquireAhead: async (...args: unknown[]) => { calls.push(["slot", ...args]); return free; }, release: async (...args: unknown[]) => { calls.push(["free", ...args]); } } : base.object?.(name, id);
  const result = await startArtifactsBranchRun(environment, workflow, index, "app", "refs/heads/feature", revision,
    pushed => answer(pushed, { ...base, object, later: made => { work.push(made); } }));
  if (makes) assert.ok(result);
  await Promise.all(work);
  return { made: created.at(-1)! as Started & { readonly params: { readonly mustRun?: { readonly at: number; readonly checks: ReadonlyArray<string>; readonly ahead?: ReadonlyArray<string>; readonly dependencies?: { readonly key?: string; readonly imageRef?: string } } } }, calls, woken, result };
};
/** That run: what it did with the Container of `test`. */
const runAhead = async ({ platform }: ReturnType<typeof host>, { id, params }: Started, more: Platform = {}) => {
  const calls: unknown[][] = [], ran: string[] = [], freed: string[] = [], base = platform(ran);
  const { released } = await run(params, { ...base, store: { ...base.store, release: async (_: string, stepId: string) => { freed.push(stepId); } }, ...more,
    onContainer: (name, method, args) => { if (name === `${id}:step=test`) calls.push([method, ...args]); } }, id);
  return { ran, calls, freed, released };
};

test("a push starts the Container of a check that must run, its slot first, and checks its commit out there; its run finds that very one", async () => {
  const at = host(), { commit, push, branch } = at;
  await push(commit());
  for (const [app, why] of [["v2", "a branch's first push, by what main planned"], ["v3", "its next, by its own"]] as const) {
    const { made, calls } = await pushAhead(at, commit({ "app.txt": app })), name = `${made.id}:step=test`;
    assert.deepEqual(made.params.mustRun?.ahead, ["test"], `${why}: not what waits for it`);
    assert.deepEqual(calls.map(([call, on]) => [call, on]), [["slot", made.id], ["start", name], ["checkout", name]], why);
    const { ran, calls: own, freed } = await runAhead(at, made);
    assert.deepEqual(ran, ["test", "ship"]);
    // The same image, size, setup and commit, or the run would throw it away. No secret in it, and the read token only for its checkout.
    const plain = (value: unknown) => JSON.parse(JSON.stringify(value)), asked = (named: string) => plain(own.find(([method]) => method === named)!.slice(1));
    assert.deepEqual(plain(calls[1]!.slice(2, -1)), asked("startFork"));
    const [id, repository, revision, folder, options] = asked("hasForkCheckout");
    assert.equal(folder, "/workspace/repository", "where a checkout goes that names no folder");
    assert.deepEqual(plain(calls[2]!.slice(2)), [id, repository, revision, null, options, "read"]);
    assert.ok(!/TOKEN|"one"/.test(JSON.stringify(calls)) && !JSON.stringify([calls.slice(0, 2), made]).includes('"read"'));
    assert.equal(own.filter(([method]) => method === "release").length, 1);
    assert.equal(freed.filter(step => step === "test").length, 1);
    assert.notEqual(await branch(commit({ "app.txt": app })), undefined);
  }
});

test("the Container starts while its run is still being made, in an Object that woke while the push was asking", async () => {
  const at = host({ shared: true, two: true }), { commit, push, created } = at;
  await push(commit());
  const order: string[] = [], base = at.platform(), revision = commit({ "app.txt": "v2" }), work: Promise<unknown>[] = [];
  let make = () => {}, tokens = 0;
  const making = new Promise<void>(resolve => { make = resolve; }), repo = await at.environment.ARTIFACTS.get("app");
  const environment = { ...at.environment, ARTIFACTS: { get: async () => Object.assign(Object.create(repo as object), { createToken: async () => { tokens++; return { plaintext: "read" }; } }) } } as never;
  const object = (name: string, id: string) => name === "WorkspaceContainer" ? { wake: async () => { order.push("wake"); }, startAhead: async () => { order.push("start"); }, checkoutAhead: async () => { order.push("checkout"); } }
    : name === "Host" ? { ...base.store, acquireAhead: async () => { order.push("slot"); return true; } } : base.object?.(name, id);
  const workflow = { ...at.workflow as object, create: async (made: Started) => { order.push("create"); await making; created.push(made); } } as never;
  const started = startArtifactsBranchRun(environment, workflow, at.index, "app", "refs/heads/feature", revision, async pushed => {
    const said = await answer(pushed, { ...base, environment, object, later: made => { work.push(made); } });
    order.push("asked");
    return said;
  });
  while (order.filter(each => each === "checkout").length < 2) await new Promise(resolve => setTimeout(resolve, 1));
  assert.deepEqual(order, ["wake", "wake", "asked", "create", "slot", "slot", "start", "start", "checkout", "checkout"]);
  assert.equal(tokens, 1, "one read token for every checkout");
  assert.notEqual(created.at(-1)?.params.revision, revision, "no run yet");
  make();
  assert.ok(await started);
  await Promise.all(work);
});

test("an unchanged push takes no slot and starts no Container; a landing wakes nothing", async () => {
  const at = host(), { commit, push, index, workflow, environment, platform, created } = at;
  await push(commit());
  await pushAhead(at, commit({ "app.txt": "v2" })).then(({ made }) => at.execute(made));
  const seen: string[] = [], base = platform(), runs = created.length;
  const watched: Answered = pushed => answer(pushed, { ...base, later: () => {}, object: (name, id) => name === "WorkspaceContainer" ? new Proxy({}, { get: (_, method) => async () => { seen.push(String(method)); } })
    : name === "Host" ? { ...base.store, acquireAhead: async () => { seen.push("slot"); return true; } } : base.object?.(name, id) });
  const answeredBy = await startArtifactsBranchRun(environment, workflow, index, "app", "refs/heads/feature", commit({ "app.txt": "v2" }), watched);
  assert.ok("answered" in answeredBy!);
  assert.deepEqual(seen, ["wake"]);
  const next = commit();
  await at.queue(next);
  await index.setLanded("app", "main", next);
  await startLandedRun(environment, workflow, index, "app", "main", next, watched);
  assert.deepEqual([seen, created.length], [["wake"], runs]);
});

test("a run that can't be made stops the Container its push started, and frees its slot; one that another push made keeps it", async () => {
  for (const [what, exists] of [["no run", false], ["another push made it", true]] as const) {
    const at = host(), { commit, push } = at;
    await push(commit());
    const revision = commit({ "app.txt": "v2" }), id = artifactsRunId("app", revision);
    let there = false;
    const { calls, result } = await pushAhead({ ...at, workflow: { create: async () => { there = exists; throw Error("no"); }, get: async (wanted: string) => { if (wanted !== id || !there) throw Error("instance.not_found"); return { status: async () => ({ status: "queued" }) }; } } as never }, revision, true, false);
    assert.deepEqual(calls.map(([call]) => call).sort(), exists ? ["checkout", "slot", "start"] : ["checkout", "free", "slot", "start", "stop"], what);
    assert.deepEqual(result, exists ? { instanceId: id, started: false } : undefined, what);
  }
});

test("a branch's first push goes by what the queue planned last, not by an older plan of main's own run", async () => {
  const at = host(), { commit, push, index } = at;
  await push(commit());
  const queued = queueRef("main", "landed"), { plan, ...kept } = await index.keptPlan("app", queued) as unknown as { readonly plan: { readonly first: unknown } };
  await index.keepPlan("app", queued, { ...kept, plan: { checks: ["test"], first: plan.first, reads: [".agents/ci.ts"], dirs: [] } } as never);
  // As an older version of the host kept it: without the checks a run starts with.
  await index.keepPlan("app", main, { ...await index.keptPlan("app", main), plan: { checks: ["test"], reads: [".agents/ci.ts"], dirs: [] } } as never);
  assert.deepEqual((await pushAhead(at, commit({ "app.txt": "v2" }))).made.params.mustRun?.ahead, ["test"]);
});

test("the project's image that a push chose, with what it chose it by, is the one its run starts from, without asking again", async () => {
  const at = host(), { commit, push, platform } = at, files = { "package.json": "{}", "pnpm-lock.yaml": "1" }, ref = `registry.cloudflare.com/${"a".repeat(32)}/app-images@sha256:${"0".repeat(64)}`;
  await push(commit(files as never));
  let asked = 0;
  const imaged = { ...at, platform: (ran?: string[]) => { const base = platform(ran); return { ...base, environment: { ...base.environment, CLOUDFLARE_CONTAINERS_TOKEN: "c", EFFECT_CI_DEPLOY_ACCOUNT_ID: "a".repeat(32) },
    store: { ...base.store, usesDependencyImage: async () => {}, dependencyImage: async () => { asked++; return { image: { name: "one", ref, key: "another lockfile's", foundation: imageFoundation() } }; } } }; } } as typeof at;
  // The first in that image, so it's planned again.
  await runAhead(imaged, (await pushAhead(imaged, commit({ ...files, "app.txt": "v2" } as never))).made);
  asked = 0;
  const { made, calls } = await pushAhead(imaged, commit({ ...files, "app.txt": "v3" } as never)), { dependencies } = made.params.mustRun!;
  assert.equal(dependencies?.imageRef, ref);
  assert.match(dependencies!.key!, /^[0-9a-f]+$/);
  assert.equal(asked, 1);
  const { calls: own, ran } = await runAhead(imaged, made);
  assert.equal(asked, 1);
  assert.deepEqual(ran, ["test", "ship"]);
  assert.deepEqual(JSON.parse(JSON.stringify(own.find(([method]) => method === "startFork")!.slice(1))), JSON.parse(JSON.stringify(calls[1]!.slice(2, -1))));
  assert.ok(JSON.stringify(calls[1]).includes(ref));
});

test("a push starts nothing for a check that may ask or wait, that main's event decides, or that finds no free slot", async t => {
  for (const [what, first, ahead] of [["neither", {}, ["test"]], ["asks for an approval", { approvals: [{}] }], ["runs on some events only", { condition: { _tag: "event", oneOf: ["Push"] } }]] as const) await t.test(what, async () => {
    const at = host({ first, shared: true }), { commit, push } = at;
    await push(commit());
    const { made, calls } = await pushAhead(at, commit({ "app.txt": "v2" }));
    assert.deepEqual([made.params.mustRun?.ahead, calls.length], [ahead, ahead ? 3 : 0]);
  });
  await t.test("no free slot", async () => {
    const at = host(), { commit, push } = at;
    await push(commit());
    const { made, calls } = await pushAhead(at, commit({ "app.txt": "v2" }), false);
    assert.deepEqual(calls.map(([call]) => call), ["slot"]);
    assert.deepEqual((await runAhead(at, made)).ran, ["test", "ship"]);
  });
});

test("a Container the push started is released, with its slot, when its run reuses the check, fails first or is planned otherwise", async () => {
  const at = host(), { commit, push } = at;
  await push(commit());
  const { made } = await pushAhead(at, commit({ "app.txt": "v2" }));
  const plan = () => JSON.stringify({ plan: plannedSteps([{ id: "other", target: "other", dependencies: [], after: [] }]) });
  for (const [what, params, more] of [
    ["reused", { ...made.params, revision: commit(), mustRun: { ...made.params.mustRun!, checks: [] } } as Started["params"], {}],
    ["fails first", made.params, { onStep: (name: string) => { if (name === "identify the image") throw Error("no"); } }],
    ["planned otherwise", { ...made.params, ref: undefined } as Started["params"], { plan }],
  ] as const) {
    const { calls, freed, released } = await runAhead(at, { id: `${made.id}-${what}`, params }, more);
    assert.deepEqual(calls.map(([method]) => method), ["release"], what);
    assert.ok(released.includes(`${made.id}-${what}:step=test`) && freed.includes("test"), what);
  }
});

test("a push reads what changed while the image of its project is chosen, not after", async () => {
  const at = host(), { commit, push } = at, files = { "package.json": "{}", "pnpm-lock.yaml": "1" }, first = commit(files as never);
  await push(first);
  // The image's choice reads the pushed commit once. What changed since the last one reads it too, and has that one from before.
  const second = commit({ ...files, "app.txt": "v2" } as never);
  let read = () => {}, inTime: boolean | undefined, reads = 0;
  const reading = new Promise<true>(resolve => { read = () => resolve(true); });
  const platform = (ran?: string[]) => {
    const base = at.platform(ran), { ARTIFACTS } = base.environment as { ARTIFACTS: { get(repo: string): Promise<{ readCommit(id: string): Promise<unknown> }> } };
    const artifacts = { get: async (repo: string) => { const opened = await ARTIFACTS.get(repo); return { ...opened, readCommit: (id: string) => { if (id === second && ++reads === 2) read(); return opened.readCommit(id); } }; } };
    return { ...base, environment: { ...base.environment, ARTIFACTS: artifacts, CLOUDFLARE_CONTAINERS_TOKEN: "c", EFFECT_CI_DEPLOY_ACCOUNT_ID: "a".repeat(32) },
      store: { ...base.store, dependencyImage: async () => { inTime ??= await Promise.race([reading, new Promise<false>(resolve => setTimeout(resolve, 500, false))]); return {}; } } };
  };
  await pushAhead({ ...at, platform } as typeof at, second);
  assert.equal(inTime, true);
});

test("while a check's Container gets ready its host reads what the commit changed, so the check's question reads nothing", async () => {
  const at = host(), first = at.commit(), second = at.commit({ "app.txt": "v2" }, first);
  let opened = 0;
  const base = at.platform(), { ARTIFACTS } = base.environment as { ARTIFACTS: { get(repo: string): Promise<object> } };
  const environment = { ...base.environment, ARTIFACTS: { get: (repo: string) => { opened++; return ARTIFACTS.get(repo); } } };
  const exports = { Branch: { getByName: () => ({}) }, Host: { getByName: () => ({}) } }, repository = url;
  await WorkspaceContainer.prepareWith!(environment, repository, second);
  assert.ok(opened > 0);
  opened = 0;
  const branch = await WorkspaceContainer.supersedeWith!(environment, { exports, parameters: { trigger: "remote", repository, revision: second, ref: "refs/heads/feature" } as never });
  assert.deepEqual([...(await branch!.changes(first, second)).files], ["app.txt"]);
  assert.equal(opened, 0);
});

test("a new branch's first push that needs nothing starts no run: planned for its own event, and every check of that plan has a pass", async () => {
  const { commit, push, branch, created, plans, keys, execute, workflow, index, answered } = host({ sandbox: plan => plan }), first = commit(), empty = commit(), readme = commit({ "README.md": "2" });
  await push(first);
  const runs = created.length;
  plans.length = 0;
  assert.equal(await branch(empty), "answered");
  const heard = await answered({ repository: url, ref: "refs/heads/feature", revision: readme }) as { reused?: ReadonlyArray<object>; skipped?: ReadonlyArray<string> };
  assert.deepEqual([heard.reused, heard.skipped], [[{ check: "test", commit: first, why: "inputs unchanged" }], ["ship: skipped, only on main", "smoke: skipped, only on main"]]);
  plans.length = 1;
  assert.equal(await branch(readme), "answered", "its next push too: the branch still has no run");
  assert.equal(created.length, runs);
  assert.deepEqual(plans, ["push refs/heads/feature", "push refs/heads/feature"]);
  // Main's run answers, and it shipped. This commit didn't.
  const { [empty]: shown } = await commitsChecks(workflow, index, "app", [empty], ["main"]);
  assert.deepEqual(shown?.checks, [{ name: "test", status: "passed" }]);
  assert.equal(shown?.why, "checks passed on main, nothing they read changed; ship: skipped, only on main; smoke: skipped, only on main");
  // Step, folder, command, what it runs in: a run of the same push asks the very same.
  const third = commit();
  keys.length = 0;
  assert.equal(await branch(third, "other"), "answered");
  const byPush = [...new Set(keys.splice(0))];
  assert.deepEqual(await execute({ id: "same-push", params: { trigger: "remote", repository: url, ref: "refs/heads/other", revision: third } as never }), []);
  assert.deepEqual([...new Set(keys)], byPush);
  assert.equal(byPush.length, 1);
});

test("a new branch's first push gets a run when its own plan holds more than checks that passed", async t => {
  const one = (more: object) => (plan: any) => ({ plan: { ...plan.plan, next: { ...plan.plan.next, checks: plan.plan.next.checks.map((check: object) => ({ ...check, ...more })) } } });
  const node = (more: object) => (plan: any) => ({ plan: { ...plan.plan, nodes: plan.plan.nodes.map((each: { id: string }) => each.id === "test" ? { ...each, ...more } : each) } });
  for (const [name, sandbox] of [
    ["ci.ts goes on, or throws, after its checks", plan => ({ plan: { ...plan.plan, next: { ...plan.plan.next, passes: false } } })],
    ["it goes on when one fails", one({ recovers: "own" })], ["it looks at why one failed", one({ looks: true })], ["one needs steps only its Container runs", one({ needs: ["other"] })],
    ["one always runs", node({ always: true })], ["one asks for an approval", node({ approvals: [{ key: "0123456789abcdef" }] })], ["what one asks is a guess", node({ approvals: [{ key: "0123456789abcdef", guessed: true }] })],
    ["a value only a run knows decides", node({ unsure: true })], ["it asks for other steps each time", plan => ({ plan: { ...plan.plan, next: { ...plan.plan.next, varies: true } } })],
    ["it can't be planned", () => ({ ok: false, error: { message: "no" } })],
    ["a check only a branch has", () => plannedSteps([{ id: "test", target: "test" }, { id: "lint", target: "lint" }])],
  ] as ReadonlyArray<readonly [string, (plan: any) => object]>) await t.test(name, async () => {
    const { commit, push, created, index, workflow, environment, answered } = host({ sandbox });
    await push(commit());
    const runs = created.length;
    await startArtifactsBranchRun(environment, workflow, index, "app", "refs/heads/feature", commit(), answered);
    assert.equal(created.length, runs + 1);
  });
  await t.test("its commit changed what a check read", async () => {
    const { commit, push, branch, plans } = host({ sandbox: plan => plan });
    await push(commit());
    plans.length = 0;
    assert.deepEqual(await branch(commit({ "app.txt": "2" })), ["test"]);
    assert.equal(plans.length, 1, "the push didn't plan it: the run starts as soon as ever");
  });
});

for (const [how, ends, ran] of [["passes", "pass", []], ["fails", "fail", ["test"]], ["is stopped", "stop", ["test"]]] as const) test(`a check that an earlier push's run is still at waits with no slot and no Container, and that one ${how}`, async () => {
  const at = host({ shared: true }), { commit, push, hold, execute } = at, own = commit({ "app.txt": "v2" });
  await push(commit());
  const { made: first } = await pushAhead(at, own), test = hold(own, "test"), going = execute(first);
  await test.reached;
  const { made, calls } = await pushAhead(at, commit({ "app.txt": "v2", "README.md": "2" }));
  assert.deepEqual([made.params.mustRun, calls], [undefined, []], "the push starts nothing for it");
  const slots: string[] = [], base = at.platform();
  let waits = () => {};
  const waiting = new Promise<void>(resolve => { waits = resolve; }), records = base.object!("Branch", JSON.stringify(["branch", url, "feature"])) as BranchState;
  const second = runAhead(at, made, { onWait: async type => { waits(); await base.onWait!(type); }, onSlot: async () => {}, store: { ...base.store, acquire: async (_: string, stepId: string) => { slots.push(stepId); return true; } } });
  await waiting;
  assert.deepEqual(await records.waiting(made.id), [`test: waiting for the result of run ${first.id}. If someone stopped that run, start this step again: both go on`]);
  assert.deepEqual(slots, []);
  if (ends === "stop") await records.ended(first.id); else test.release(ends === "fail");
  const { ran: did, calls: own2 } = await second;
  assert.deepEqual(did, ran);
  assert.deepEqual(slots, ran);
  if (!ran.length) assert.deepEqual(own2, [], "its Object was never called");
  assert.deepEqual(await records.waiting(made.id), []);
  test.release();
  await going;
});

test("a check that an earlier push's run is still at runs at once when this push changed what it read", async () => {
  const at = host({ shared: true }), { commit, push, hold, execute } = at, own = commit({ "app.txt": "v2" });
  await push(commit());
  const { made: first } = await pushAhead(at, own), test = hold(own, "test"), going = execute(first);
  await test.reached;
  const { made } = await pushAhead(at, commit({ "app.txt": "v3" }));
  assert.deepEqual(made.params.mustRun?.ahead, ["test"]);
  assert.deepEqual((await runAhead(at, made)).ran, ["test"]);
  test.release();
  await going;
});

test("a project in its own CI.image: a push that changes nothing a check read starts no run, on its branch, in the queue or on main", async t => {
  const own = { "Dockerfile": "node:24" }, plan = (planned: any) => planned;
  const { commit, push, branch, created, keys, execute } = host({ sandbox: plan, image: true });
  assert.deepEqual(await push(commit(own)), all);
  const runs = created.length;
  assert.deepEqual(await push(commit(own)), none, "an empty commit");
  assert.deepEqual(await push(commit({ ...own, "README.md": "2" })), none);
  keys.length = 0;
  const fresh = commit({ ...own, "README.md": "3" });
  assert.equal(await branch(fresh), "answered", "a new branch, planned for its own event in the same image");
  assert.equal(created.length, runs);
  const byPush = [...new Set(keys.splice(0))];
  assert.deepEqual(await execute({ id: "same-push", params: { trigger: "remote", repository: url, ref: "refs/heads/feature", revision: fresh } as never }), []);
  assert.deepEqual([...new Set(keys)], byPush, "a run of the same push asks the very same");
  assert.equal(await branch(commit(own)), "answered", "and after a run of its own");
  assert.deepEqual(await branch(commit({ ...own, "app.txt": "2" })), ["test"], "a file a check read");
  await t.test("one the host can't read", async () => {
    const before = created.length;
    assert.notEqual(await branch(commit({ "Dockerfile": "unread" })), "answered");
    assert.equal(created.length, before + 1);
  });
});

test("a new branch of a project in its own CI.image gets a run when its own event asks for another image, or for none", async t => {
  const own = { "Dockerfile": "node:24" };
  for (const [name, asks] of [["none", undefined], ["another name", { message: asksImage.message.replace(label, "image-aaaaaaaaaaaa") }], ["another Dockerfile", { message: asksImage.message.replace(".agents/", "") }]] as const) await t.test(name, async () => {
    const { commit, push, created, index, workflow, environment, answered } = host({ sandbox: plan => plan, image: true });
    await push(commit(own));
    const load = (environment as any).LOADER.load().getEntrypoint().plan, runs = created.length;
    (environment as any).LOADER = { load: () => ({ getEntrypoint: () => ({ plan: async (...args: ReadonlyArray<unknown>) => {
      const made = await load(...args), { error, ...plan } = JSON.parse(made.planned).plan;
      return error ? { ...made, planned: JSON.stringify({ plan: { ...plan, ...(asks ? { error: asks } : {}) } }) } : made;
    } }) }) };
    await startArtifactsBranchRun(environment, workflow, index, "app", "refs/heads/feature", commit(own), answered);
    assert.equal(created.length, runs + 1);
  });
});

test("a project where only some steps ask for a CI.image always gets its run: its checks passed in two images", async () => {
  const { commit, push } = host({ sandbox: plan => plan, image: { imaged: ["ship"] } });
  await push(commit({ "Dockerfile": "node:24" }));
  const [, main] = await push(commit({ "Dockerfile": "node:24" }));
  assert.notEqual(main, "answered");
});
