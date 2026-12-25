import assert from "node:assert/strict";
import test from "node:test";
import { artifactsRunId, landedRunId, queueRef, queueRunId, dispatchArtifactsPush, landPendingMerge, updateRef, type PendingMerge, type RunIndex, type Answered } from "./artifacts-push.ts";
import { createHash } from "node:crypto";
import { inflateSync } from "node:zlib";
import { firstError } from "./failure-lines.ts";
import { approvalLines, checkEndStep, eventLines, gitEndpoint, keepalive, pkt, readPkts, offerQuiet, type GitHost } from "./git-endpoint.ts";
import { pushApprovalOf } from "./run-events.ts";
import { callsHeader, callsLine } from "./timed-calls.ts";
import { BranchQueue, memoryQueues, settleRun, type QueueState } from "./merge-queue.ts";
import { budgetNotice } from "./spend.ts";
import * as CIInternal from "@effect-ci/ci/internal";

const remote = "https://0db135ec469e2f216fcea26426f29755.artifacts.cloudflare.net/git/acme-ci/walkthrough.git";
const zero = "0".repeat(40);
const base = "b".repeat(40);
const branchTip = "1".repeat(40); // a branch commit on top of main that already passed
const squash = "2".repeat(40); // a squash of it: new commit, same files
const fresh = "3".repeat(40); // a commit nothing has checked; its run passes
const broken = "4".repeat(40); // its run fails
const stray = "5".repeat(40); // not on top of main
const other = "6".repeat(40); // another agent's commit on top of main; its run passes

const hash = (prefix: string, n: number) => `${prefix}${n.toString(16).padStart(40 - prefix.length, "0")}`;
const blob = (n: number) => hash("e", n);
const file = (name: string, n: number) => ({ name, mode: "100644", hash: blob(n) });

/** A repository as Artifacts gives it: once closed, it answers what was already asked and refuses the rest. */
const handle = <Calls extends object>(calls: Calls) => {
  let closed = false;
  return { ...Object.fromEntries(Object.entries(calls).map(([name, call]) => [name, async (...args: unknown[]) => {
    if (closed) throw Error("RPC stub used after being disposed.");
    return (call as (...args: unknown[]) => unknown)(...args);
  }])), [Symbol.dispose]() { closed = true; } };
};

// A host whose repository's main is at `base`. Artifacts' Git endpoint is faked
// at the protocol level: ref updates are compare-and-swaps, as recorded live, and
// the packs the host writes (its rebases) are unpacked into the fake's objects.
// A run fails when its commit's files include broken.txt.
const host = () => {
  const trees = new Map<string, ReadonlyArray<ReturnType<typeof file>>>();
  /** Files at the root only: a tree's ID is the hash of its entries, which the rebase checks. */
  const tree = (...entries: ReadonlyArray<ReturnType<typeof file>>) => {
    const body = Buffer.concat([...entries].sort((a, b) => a.name < b.name ? -1 : 1).flatMap(entry => [Buffer.from(`${entry.mode} ${entry.name}\0`), Buffer.from(entry.hash, "hex")]));
    const id = createHash("sha1").update(`tree ${body.length}\0`).update(body).digest("hex");
    trees.set(id, entries);
    return id;
  };
  const readme = file("README.md", 0);
  const commits = new Map<string, { parents: string[]; treeHash: string; message: string }>([
    [base, { parents: [], treeHash: tree(readme), message: "base" }], [branchTip, { parents: [base], treeHash: tree(readme, file("branch.txt", 1)), message: "branch" }],
    [squash, { parents: [base], treeHash: tree(readme, file("branch.txt", 1)), message: "squash" }], [fresh, { parents: [base], treeHash: tree(readme, file("fresh.txt", 2)), message: "fresh" }],
    [broken, { parents: [base], treeHash: tree(readme, file("broken.txt", 3)), message: "broken" }], [stray, { parents: [], treeHash: tree(file("stray.txt", 4)), message: "stray" }],
    [other, { parents: [base], treeHash: tree(readme, file("other.txt", 5)), message: "other" }],
  ]);
  /** A commit on `parent` that adds files, or replaces README.md. */
  const commit = (parent: string, files: Record<string, number>, message = Object.keys(files).join(" ")) => {
    const n = commits.size + 100;
    const entries = new Map(trees.get(commits.get(parent)!.treeHash)!.map(entry => [entry.name, entry]));
    for (const [name, blobN] of Object.entries(files)) entries.set(name, file(name, blobN));
    const id = hash("c", n);
    commits.set(id, { parents: [parent], treeHash: tree(...entries.values()), message });
    return id;
  };
  const filesAt = (revision: string) => trees.get(commits.get(revision)!.treeHash)!.map(entry => entry.name);
  const refs = new Map([["refs/heads/main", base]]);
  const states = new Map<string, string>();
  const created: string[] = [];
  const params = new Map<string, { readonly ref?: string; readonly queue?: { readonly base: string } }>();
  /** Runs finish as soon as they start, unless held running or waiting (for an approval). */
  let hold: false | "running" | "waiting" = false;
  const verdict = (revision: string) => filesAt(revision).includes("broken.txt") ? "errored" : "complete";
  const workflow = {
    create: async ({ id, params: given }: { id: string; params: { revision: string; ref?: string; queue?: { base: string } } }) => {
      if (states.has(id)) throw Error("exists");
      created.push(id);
      params.set(id, { ...(given.ref ? { ref: given.ref } : {}), ...(given.queue ? { queue: given.queue } : {}) });
      states.set(id, hold ? `${hold}:${verdict(given.revision)}` : verdict(given.revision));
    },
    get: async (id: string) => {
      if (!states.has(id)) throw Error("not found");
      const status = states.get(id)!.split(":")[0];
      // A failed run's error carries its command's output (the encoded command diagnostics).
      const failure = { version: 1, stepId: "test", exitCode: 1, output: { stdout: "✔ counter works\n✖ queue race: broken on purpose\n", stderr: "" } };
      return { status: async () => ({ status, ...(status === "complete" ? { output: {} } : {}),
        ...(status === "errored" ? { error: { name: "Error", message: `[effect-ci-command-error-v1]${JSON.stringify(failure)}` } } : {}) }) };
    },
  } as unknown as Workflow<never>;
  const release = () => { hold = false; for (const [id, state] of states) if (state.includes(":")) states.set(id, state.slice(state.indexOf(":") + 1)); };
  const ARTIFACTS = {
    get: async () => handle({
      info: async () => ({ remote, defaultBranch: "main" }),
      log: async ({ ref }: { ref: string }) => { const hash = refs.get(ref) ?? refs.get(`refs/heads/${ref}`); return hash ? [{ hash }] : []; },
      readCommit: async (hash: string) => commits.has(hash)
        ? { hash, author: { name: "agent", email: "agent@example.invalid" }, authoredAt: 1, committedAt: 1, ...commits.get(hash)! } : null,
      readTree: async (hash: string) => trees.get(hash) ?? null,
      createToken: async () => ({ plaintext: "write-token" }),
    }),
  } as unknown as Artifacts;
  const store = new Map<string, string>();
  const pending = new Map<string, PendingMerge>();
  const index: RunIndex = {
    runFor: async (repo, revision) => store.get(`c/${repo}/${revision}`),
    setRunFor: async (repo, revision, id) => { store.set(`c/${repo}/${revision}`, id); },
    recordHostMove: async (repo, branch, before, after) => { store.set(`h/${repo}/${branch}/${before}/${after}`, "1"); },
    forgetHostMove: async (repo, branch, before, after) => { store.delete(`h/${repo}/${branch}/${before}/${after}`); },
    takeHostMove: async (repo, branch, before, after) => store.delete(`h/${repo}/${branch}/${before}/${after}`),
    landed: async (repo, branch, revision) => store.has(`l/${repo}/${branch}/${revision}`),
    setLanded: async (repo, branch, revision) => { store.set(`l/${repo}/${branch}/${revision}`, "1"); },
    setPendingMerge: async (repo, revision, merge) => { pending.set(`${repo}/${revision}`, merge); },
    pendingMerge: async (repo, revision) => pending.get(`${repo}/${revision}`),
    takePendingMerge: async (repo, revision) => { const merge = pending.get(`${repo}/${revision}`); pending.delete(`${repo}/${revision}`); return merge; },
  };
  const environment = { ARTIFACTS, EFFECT_CI_ARTIFACTS_NAMESPACE: "acme-ci" };
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    assert.equal(url, `${remote}/git-receive-pack`);
    const body = new Uint8Array(init.body as Uint8Array);
    const commands = readPkts(body);
    unpack(body.subarray(commands.end));
    const lines = commands.lines.map(line => new TextDecoder().decode(line).split("\0")[0]!.trim());
    // Live Artifacts answers a push that asked for `quiet` with an empty body: no report at all.
    if (commands.lines[0] && new TextDecoder().decode(commands.lines[0]).split("\0")[1]?.split(" ").includes("quiet")) return new Response("");
    if (lines.some(line => line.split(" ")[1] === zero)) await deletes;
    const answers = lines.map(line => {
      const [before, after, ref] = line.split(" ") as [string, string, string];
      if ((refs.get(ref) ?? zero) !== before) return `ng ${ref} stale ref`;
      if (after === zero) refs.delete(ref); else refs.set(ref, after);
      return `ok ${ref}`;
    });
    return new Response(new Blob([pkt("unpack ok\n"), ...answers.map(answer => pkt(`${answer}\n`)), new TextEncoder().encode("0000")]));
  }) as typeof fetch;
  /** The host's own packs: whole commits and trees. */
  const unpack = (pack: Uint8Array) => {
    if (new TextDecoder().decode(pack.subarray(0, 4)) !== "PACK" || new DataView(pack.buffer, pack.byteOffset).getUint32(4) !== 2) return;
    let offset = 12;
    for (let count = new DataView(pack.buffer, pack.byteOffset).getUint32(8); count > 0; count--) {
      const type = (pack[offset]! >> 4) & 7;
      while (pack[offset++]! & 0x80);
      const { buffer: object, engine } = inflateSync(pack.subarray(offset), { info: true }) as unknown as { buffer: Buffer; engine: { bytesWritten: number } };
      offset += engine.bytesWritten;
      const header = new TextEncoder().encode(`${type === 1 ? "commit" : "tree"} ${object.length}\0`);
      const id = createHash("sha1").update(header).update(object).digest("hex");
      if (type === 1) {
        const text = object.toString();
        commits.set(id, { treeHash: text.match(/^tree (\S+)/m)![1]!, parents: [...text.matchAll(/^parent (\S+)/gm)].map(match => match[1]!),
          message: text.slice(text.indexOf("\n\n") + 2).replace(/\n$/, "") });
      } else {
        const entries: Array<{ name: string; mode: string; hash: string }> = [];
        for (let at = 0; at < object.length;) {
          const nul = object.indexOf(0, at);
          const [mode, name] = object.subarray(at, nul).toString().split(" ") as [string, string];
          entries.push({ name, mode, hash: Buffer.from(object.subarray(nul + 1, nul + 21)).toString("hex") });
          at = nul + 21;
        }
        trees.set(id, entries);
      }
    }
  };
  // The branch tip passed on its own push, on a feature branch.
  states.set(artifactsRunId("walkthrough", branchTip), "complete");

  /** `git push` through the host: one ref update, side-band on. Returns what Git prints and its report. */
  /** What storage waits for before it deletes a ref, and what the queue left for after the answer. */
  let deletes: Promise<void> = Promise.resolve(), leaves = false;
  const left: Promise<unknown>[] = [];
  let answered: Answered | undefined, pollMs = 5, prepare: GitHost["prepare"];
  /** Like `ci push`: ask for the host's own line about the push, with what each check did. */
  let tell = false;
  let events: (id: string, cursor?: number) => Promise<Response> = async () => new Response("");
  const push = (ref: string, before: string, after: string, onLine?: (line: string) => void) => pushAll([[ref, before, after]], "quiet", onLine);
  const pushAll = async (updates: ReadonlyArray<readonly [ref: string, before: string, after: string]>, capability: "quiet" | "atomic", onLine?: (line: string) => void) => {
    const request = concat(...updates.map(([ref, before, after], n) =>
      pkt(`${before} ${after} ${ref}${n ? "" : `\0 report-status side-band-64k ${capability} object-format=sha1 agent=git/2.50`}\n`)), new TextEncoder().encode("0000PACK-bytes"));
    const response = await gitEndpoint(new Request("https://host.invalid/git/walkthrough.git/git-receive-pack", { method: "POST", body: request, ...(tell ? { headers: { [callsHeader]: "1" } } : {}) }), {
      ...(tell ? { calls: { time: (_where: string, _name: string, call: () => unknown) => call(), log: () => ({ received: 0, answered: 0, calls: [] }) } as unknown as NonNullable<GitHost["calls"]> } : {}),
      environment, workflow, index, runUrl: id => `https://host.invalid/runs/${id}`,
      events: (id, cursor) => events(id, cursor), queue, pollMs, containerWaitMs: 100, ...(answered ? { answered } : {}), ...(prepare ? { prepare } : {}),
    });
    let bytes = new Uint8Array();
    const reader = response.body!.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes = concat(bytes, value);
      if (onLine) for (const line of value.length ? new TextDecoder().decode(value).split("\n") : []) onLine(line);
    }
    const progress: string[] = [];
    let reportBytes = new Uint8Array();
    for (const line of readPkts(bytes).lines) {
      if (line[0] === 2) progress.push(...new TextDecoder().decode(line.subarray(1)).trimEnd().split("\n"));
      if (line[0] === 1) reportBytes = concat(reportBytes, line.subarray(1));
    }
    const report = readPkts(reportBytes).lines.map(line => new TextDecoder().decode(line).trimEnd());
    return { progress, report };
  };
  const queue = memoryQueues({ environment, workflow, index, get later() { return leaves ? (work: Promise<unknown>) => { left.push(work); } : undefined; }, answered: async pushed => answered?.(pushed), runUrl: id => `https://host.invalid/runs/${id}` });
  const dispatch = async (after: string) => {
    const before = refs.get("refs/heads/main")!;
    refs.set("refs/heads/main", after);
    return dispatchArtifactsPush({ type: "cf.artifacts.repo.pushed", source: { namespace: "acme-ci", repoName: "walkthrough" },
      payload: { ref: "refs/heads/main", before, after } }, environment, workflow, index);
  };
  /** main's history, newest first, by message. */
  const history = () => {
    const messages: string[] = [];
    for (let at: string | undefined = refs.get("refs/heads/main"); at; at = commits.get(at)?.parents[0]) messages.push(commits.get(at)!.message);
    return messages;
  };
  return { left, leave: (until: Promise<void>) => { leaves = true; deletes = until; }, refs, states, created, params, workflow, queue, push, pushAll, answerWith: (next: Answered) => { answered = next; }, tellCalls: () => { tell = true; }, pollEvery: (ms: number) => { pollMs = ms; }, prepareWith: (next: GitHost["prepare"]) => { prepare = next; }, setEvents: (next: typeof events) => { events = next; }, dispatch, environment, index, commit, filesAt, history, release,
    holdRuns: () => { hold = "running"; }, holdForApproval: () => { hold = "waiting"; }, restore: () => { globalThis.fetch = realFetch; } };
};

const concat = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((size, part) => size + part.length, 0));
  parts.reduce((offset, part) => (out.set(part, offset), offset + part.length), 0);
  return out;
};

test("git push to main: the commit runs as a MergeQueue event, lands, then main gets its own run (checks replay there, deploys run)", async t => {
  const { refs, created, params, push, restore } = host();
  t.after(restore);
  const { report } = await push("refs/heads/main", base, squash);
  assert.deepEqual(report, ["unpack ok", "ok refs/heads/main"]);
  assert.deepEqual(created, [queueRunId("walkthrough", "main", squash), landedRunId("walkthrough", "main", squash)],
    "not the branch's run: the queue's, then main's own after it lands");
  // Before it lands, nothing about the run says main: no `event.branch === "main"`, no deploy token.
  assert.deepEqual(params.get(queueRunId("walkthrough", "main", squash)), { ref: queueRef("main", squash), queue: { base: "main" } });
  assert.deepEqual(params.get(landedRunId("walkthrough", "main", squash)), { ref: "refs/heads/main" });
  assert.equal(refs.get("refs/heads/main"), squash);
  assert.equal(refs.has(queueRef("main", squash)), false, "the candidate ref is cleaned up");
});

test("git push of an unchecked commit to main: the run decides, and Git hears why", async t => {
  const { refs, push, restore } = host();
  t.after(restore);
  const red = await push("refs/heads/main", base, broken);
  assert.match(red.report[1]!, /^ng refs\/heads\/main checks failed/);
  assert.equal(refs.get("refs/heads/main"), base, "a failing commit never reaches main");
  assert.equal(refs.has(queueRef("main", broken)), false);
  // What failed, not only that it did: the queue's run error carries the failed command's output (#751's tail).
  const refused = red.progress.findIndex(line => line.includes("was not updated"));
  assert.ok(refused > 0 && red.progress.slice(0, refused).some(line => line.includes("✖ queue race: broken on purpose")), red.progress.join("\n"));
  const green = await push("refs/heads/main", base, fresh);
  assert.deepEqual(green.report, ["unpack ok", "ok refs/heads/main"]);
  assert.equal(refs.get("refs/heads/main"), fresh);
});

test("a run whose checks passed but whose deploy credentials are not revoked does not land, and Git hears why", async t => {
  const { refs, states, created, workflow, queue, push, holdRuns, restore } = host();
  t.after(restore);
  holdRuns();
  const get = workflow.get.bind(workflow);
  let failure: Error | undefined;
  // The instance reads errored, with what its run threw, once the run returns.
  workflow.get = async id => failure ? { status: async () => ({ status: "errored", error: { name: "Error", message: failure!.message } }) } as never : get(id);
  const pushing = push("refs/heads/main", base, fresh);
  while (!created.length) await new Promise(resolve => setTimeout(resolve, 1));
  const main = queue("walkthrough", "main") as BranchQueue;
  const nudge = async (passed: boolean) => { if (passed) main.passed(created[0]!); await main.tick(true); };
  await settleRun({ passed: true, nudge, revoke: async () => { throw Error("Cloudflare API 500"); } }).catch(error => { failure = error; });
  assert.ok(failure, "the run fails");
  const { report, progress } = await pushing;
  assert.equal(refs.get("refs/heads/main"), base, "main does not move");
  assert.match(report[1]!, /^ng refs\/heads\/main checks failed/);
  assert.ok(progress.some(line => line.includes("deploy credentials could not be revoked") && line.includes("Cloudflare API 500")), progress.join("\n"));

  // Revoked: the run says it passed only then, and lands without its instance reading complete.
  failure = undefined;
  const again = push("refs/heads/main", base, other);
  while (created.length < 2) await new Promise(resolve => setTimeout(resolve, 1));
  let atRevoke: string | undefined;
  await settleRun({ passed: true, revoke: async () => { atRevoke = refs.get("refs/heads/main"); },
    nudge: async passed => { if (passed) main.passed(created[1]!); await main.tick(true); } });
  assert.equal(atRevoke, base, "nothing lands before its credentials are revoked");
  assert.equal(states.get(created[1]!), "running:complete");
  assert.equal(refs.get("refs/heads/main"), other);
  assert.deepEqual((await again).report, ["unpack ok", "ok refs/heads/main"]);
});

test("a push hears that it landed when it lands, not at its next look", async t => {
  const { created, queue, push, pollEvery, holdRuns, setEvents, answerWith, restore } = host();
  t.after(restore);
  holdRuns();
  pollEvery(5_000);
  setEvents(async () => new Response(new ReadableStream()));
  answerWith(async ({ queue, revision }) => queue ? undefined : { run: "its-queue-run", commit: revision });
  const pushing = push("refs/heads/main", base, fresh);
  while (!created.length) await new Promise(resolve => setTimeout(resolve, 1));
  await new Promise(resolve => setTimeout(resolve, 50));
  const main = queue("walkthrough", "main") as BranchQueue, passed = Date.now();
  main.passed(created[0]!);
  await main.tick(true);
  assert.deepEqual((await pushing).report, ["unpack ok", "ok refs/heads/main"]);
  assert.ok(Date.now() - passed < 2_000, `heard after ${Date.now() - passed} ms`);
});

test("two pushes that wait for the queue don't wake each other", async t => {
  const { queue, holdRuns, restore } = host();
  t.after(restore);
  holdRuns();
  const main = queue("walkthrough", "main") as BranchQueue, first = await main.enqueue({ before: base, after: fresh }), second = await main.enqueue({ before: base, after: other });
  const wait = async (id: string) => {
    const { seen, runId } = await main.poll(id, 0);
    const started = Date.now(), status = await main.poll(id, seen, { following: runId, ms: 200 });
    return { lines: status.lines, waited: Date.now() - started >= 190 };
  };
  assert.deepEqual(await Promise.all([wait(first.id), wait(second.id)]), [{ lines: [], waited: true }, { lines: [], waited: true }]);
});

test("a commit that passed lands with no look at where the branch is, and never over a commit that got there meanwhile", async t => {
  const { refs, created, queue, environment, filesAt, commit, holdRuns, restore } = host();
  t.after(restore);
  holdRuns();
  const main = queue("walkthrough", "main") as BranchQueue;
  let looks = 0;
  const get = environment.ARTIFACTS.get.bind(environment.ARTIFACTS);
  environment.ARTIFACTS.get = (async (name: string) => {
    const artifacts = await get(name);
    return { ...artifacts, log: async (options: never) => { looks++; return artifacts.log(options); } };
  }) as unknown as typeof environment.ARTIFACTS.get;
  await main.enqueue({ before: base, after: fresh });
  looks = 0;
  main.passed(created[0]!);
  await main.tick(true);
  assert.equal(refs.get("refs/heads/main"), fresh);
  assert.equal(looks, 0);

  // Main moved behind the queue's back: the pass was for another base, so the commit is rebased and checked again.
  const late = commit(fresh, { "late.txt": 9 }), raw = commit(fresh, { "raw.txt": 10 });
  const { id } = await main.enqueue({ before: fresh, after: late });
  const [run] = created.slice(-1);
  refs.set("refs/heads/main", raw);
  main.passed(run!);
  await main.tick(true);
  assert.equal(refs.get("refs/heads/main"), raw, "what got there stays");
  const status = await main.poll(id, 0);
  assert.equal(status.done, undefined);
  assert.notEqual(status.runId, run, "checked again, on top of it");
  main.passed(status.runId!);
  await main.tick(true);
  assert.deepEqual(filesAt(refs.get("refs/heads/main")!).sort(), ["README.md", "fresh.txt", "late.txt", "raw.txt"]);
});

test("a commit pushed straight to Artifacts lands only once its run's deploy credentials are revoked, and not when that fails", async t => {
  const { refs, workflow, environment, index, dispatch, restore } = host();
  t.after(restore);
  const run = async (revision: string, revoke: () => Promise<unknown>) => {
    await dispatch(revision);
    assert.equal(refs.get("refs/heads/main"), base, "taken back while it is checked");
    return settleRun({ passed: true, revoke, nudge: async () => {},
      land: () => landPendingMerge(environment, index, "walkthrough", revision, workflow, { queue: { base: "main" } }) });
  };
  await assert.rejects(run(fresh, async () => { throw Error("Cloudflare API 500"); }), /could not be revoked/);
  assert.equal(refs.get("refs/heads/main"), base, "main does not move");
  let atRevoke: string | undefined;
  await run(other, async () => { atRevoke = refs.get("refs/heads/main"); });
  assert.equal(atRevoke, base, "nothing lands before its credentials are revoked");
  assert.equal(refs.get("refs/heads/main"), other);
});

test("two pushes race for main: both land, in line; the second is rebased onto the first and told its new sha", async t => {
  const { refs, created, push, filesAt, history, restore } = host();
  t.after(restore);
  const [a, b] = await Promise.all([push("refs/heads/main", base, fresh), push("refs/heads/main", base, other)]);
  assert.deepEqual(a.report, ["unpack ok", "ok refs/heads/main"], a.progress.join("\n"));
  assert.deepEqual(b.report, ["unpack ok", "ok refs/heads/main"], b.progress.join("\n"));
  const head = refs.get("refs/heads/main")!;
  assert.deepEqual(history(), ["other", "fresh", "base"]);
  assert.deepEqual(filesAt(head).sort(), ["README.md", "fresh.txt", "other.txt"]);
  assert.ok(b.progress.some(line => line.includes(`rebased ${other.slice(0, 7)} onto ${fresh.slice(0, 7)}`)), b.progress.join("\n"));
  assert.ok(b.progress.includes(`effect-ci: ${other.slice(0, 7)} landed as ${head}; git fetch to see it`), b.progress.join("\n"));
  assert.ok(created.includes(queueRunId("walkthrough", "main", head)), "the rebased commit got its own run");
  assert.equal([...refs.keys()].filter(ref => ref.startsWith("refs/effect-ci/")).length, 0, "no candidate refs left");
});

test("ten agents push at once: all land in the order they queued, a broken one is refused without blocking the rest", async t => {
  const { refs, commit, push, history, holdRuns, release, restore } = host();
  t.after(restore);
  // Hold the runs so every push is in line before any lands.
  holdRuns();
  const agents = Array.from({ length: 10 }, (_, n) => commit(base, { [n === 4 ? "broken.txt" : `agent-${n}.txt`]: 1000 + n }, `agent ${n}`));
  const pushes = agents.map(after => push("refs/heads/main", base, after));
  await new Promise(resolve => setTimeout(resolve, 200));
  release();
  const results = await Promise.all(pushes);
  results.forEach((result, n) => {
    if (n === 4) assert.match(result.report[1]!, /^ng refs\/heads\/main checks failed \(https:\/\/host\.invalid\/runs\//, result.progress.join("\n"));
    else assert.deepEqual(result.report, ["unpack ok", "ok refs/heads/main"], result.progress.join("\n"));
  });
  assert.deepEqual(history(), ["agent 9", "agent 8", "agent 7", "agent 6", "agent 5", "agent 3", "agent 2", "agent 1", "agent 0", "base"]);
  // The ones stacked on the broken commit were rebuilt without it.
  assert.ok(results[5]!.progress.filter(line => line.includes("rebased")).length >= 2, results[5]!.progress.join("\n"));
  // And told so, once, by the name its own output gave that commit.
  const failed = /(\w{7}) did not pass/.exec(results[4]!.progress.join("\n"))![1];
  for (const [n, result] of results.entries())
    assert.deepEqual(result.progress.filter(line => line.includes("did not land")),
      n > 4 && n < 8 ? [`effect-ci: ${failed} ahead did not land; checking ${agents[n]!.slice(0, 7)} again without it`] : [], result.progress.join("\n"));
  assert.equal([...refs.keys()].filter(ref => ref.startsWith("refs/effect-ci/")).length, 0, "no candidate refs left");
});

test("a push on top of a commit that fails ahead of it is not told it is checked without that commit", async t => {
  const { commit, push, holdRuns, release, restore } = host();
  t.after(restore);
  holdRuns();
  const broken = commit(base, { "broken.txt": 1 }, "broken"), top = commit(broken, { "top.txt": 2 }, "top");
  const first = push("refs/heads/main", base, broken);
  await new Promise(resolve => setTimeout(resolve, 20));
  const second = push("refs/heads/main", base, top);
  await new Promise(resolve => setTimeout(resolve, 100));
  release();
  const [, { progress }] = await Promise.all([first, second]);
  const [a, b] = [broken.slice(0, 7), top.slice(0, 7)];
  assert.ok(progress.includes(`effect-ci: ${a} ahead did not land; ${b} contains it: checking ${b} again`), progress.join("\n"));
});

test("a push of two commits behind one that fails hears why it is checked again, and lands", { timeout: 10_000 }, async t => {
  const { commit, push, history, holdRuns, release, restore } = host();
  t.after(restore);
  holdRuns();
  const broken = commit(base, { "broken.txt": 1 }, "broken"), two = commit(commit(base, { "one.txt": 2 }, "one"), { "two.txt": 3 }, "two");
  const first = push("refs/heads/main", base, broken);
  await new Promise(resolve => setTimeout(resolve, 20));
  const second = push("refs/heads/main", base, two);
  await new Promise(resolve => setTimeout(resolve, 100));
  release();
  const [failed, landed] = await Promise.all([first, second]);
  assert.match(failed.report[1]!, /^ng refs\/heads\/main checks failed/, failed.progress.join("\n"));
  assert.deepEqual(landed.report, ["unpack ok", "ok refs/heads/main"], landed.progress.join("\n"));
  assert.ok(landed.progress.includes(`effect-ci: ${broken.slice(0, 7)} ahead did not land; checking ${two.slice(0, 7)} again without it`), landed.progress.join("\n"));
  assert.deepEqual(history(), ["two", "one", "base"]);
});

test("a run that failed with a commit ahead of it is never reported after the push heard of its next one", async t => {
  const { states, created, workflow, commit, push, holdRuns, release, setEvents, restore } = host();
  t.after(restore);
  holdRuns();
  // The run's last event comes, and the push looks up why it failed: the queue has the next run by then.
  const asks = new Set<string>(), { get } = workflow;
  setEvents(async id => {
    while (states.get(id)?.includes(":")) await new Promise(resolve => setTimeout(resolve, 1));
    if (id !== created[1]) return new Response("");
    asks.add(id);
    return new Response(`${JSON.stringify({ eventId: 1, type: "workflow_errored" })}\n`);
  });
  workflow.get = async id => {
    if (asks.delete(id)) {
      while (created.length < 3) await new Promise(resolve => setTimeout(resolve, 1));
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    return get(id);
  };
  const first = push("refs/heads/main", base, commit(base, { "broken.txt": 1 }, "broken"));
  await new Promise(resolve => setTimeout(resolve, 20));
  const top = commit(base, { "top.txt": 2 }, "top"), second = push("refs/heads/main", base, top);
  await new Promise(resolve => setTimeout(resolve, 100));
  release();
  const [, { progress, report }] = await Promise.all([first, second]);
  assert.deepEqual(report, ["unpack ok", "ok refs/heads/main"]);
  const next = progress.findIndex(line => line.includes("ahead did not land"));
  assert.ok(next > 0, progress.join("\n"));
  assert.deepEqual(progress.slice(next).filter(line => line.includes("checks failed")), [], progress.join("\n"));
});

test("a run waiting for approval at the front: pushes behind it hear why they wait, and a re-push joins its entry", async t => {
  const { refs, created, commit, push, history, holdForApproval, release, restore } = host();
  t.after(restore);
  holdForApproval();
  const next = commit(base, { "next.txt": 900 }, "next");
  const first = push("refs/heads/main", base, fresh);
  await new Promise(resolve => setTimeout(resolve, 50));
  // The same commit again (a pusher who gave up and retried), then another agent's commit.
  const again = push("refs/heads/main", base, fresh);
  const behind = push("refs/heads/main", base, next);
  await new Promise(resolve => setTimeout(resolve, 100));
  release();
  const [a, b, c] = await Promise.all([first, again, behind]);
  for (const result of [a, b, c]) assert.deepEqual(result.report, ["unpack ok", "ok refs/heads/main"], result.progress.join("\n"));
  assert.deepEqual(history(), ["next", "fresh", "base"]);
  const landed = refs.get("refs/heads/main")!;
  assert.deepEqual(created.filter(id => !id.startsWith("artifacts-landed-")), [queueRunId("walkthrough", "main", fresh), queueRunId("walkthrough", "main", landed)],
    "the re-push started no run of its own");
  assert.deepEqual(created.filter(id => id.startsWith("artifacts-landed-")).sort(),
    [landedRunId("walkthrough", "main", fresh), landedRunId("walkthrough", "main", landed)].sort(), "each landed commit gets main's own run");
  assert.deepEqual(b.progress.filter(line => line.includes("queued for main")), ["effect-ci: queued for main: first in line"], b.progress.join("\n"));
  const waiting = `effect-ci: waiting: ${fresh.slice(0, 7)} ahead waits for approval at https://host.invalid/runs/${queueRunId("walkthrough", "main", fresh)}`;
  assert.equal(c.progress.filter(line => line === waiting).length, 1, c.progress.join("\n"));
  assert.ok(!a.progress.includes(waiting), a.progress.join("\n"));
});

test("a real conflict with the queue ahead: ng with the path, and the queue moves on", async t => {
  const { refs, commit, push, history, restore } = host();
  t.after(restore);
  const ours = commit(base, { "README.md": 7 }, "ours");
  const theirs = commit(base, { "README.md": 8 }, "theirs");
  const later = commit(base, { "later.txt": 9 }, "later");
  const [a, b, c] = await Promise.all([push("refs/heads/main", base, ours), push("refs/heads/main", base, theirs), push("refs/heads/main", base, later)]);
  assert.deepEqual(a.report[1], "ok refs/heads/main");
  assert.match(b.report[1]!, /^ng refs\/heads\/main conflicts with main \(\w{7}\) in README\.md; fetch, rebase and push again$/);
  assert.deepEqual(c.report[1], "ok refs/heads/main");
  assert.deepEqual(history(), ["later", "ours", "base"]);
  assert.equal(refs.has(queueRef("main", theirs)), false);
});

test("a conflict with a commit ahead that then fails is no conflict: the push waits, then lands", async t => {
  const { commit, push, history, holdRuns, release, restore } = host();
  t.after(restore);
  const doomed = commit(base, { "README.md": 7, "broken.txt": 3 }, "doomed");
  const theirs = commit(base, { "README.md": 8 }, "theirs");
  holdRuns();
  const first = push("refs/heads/main", base, doomed);
  await new Promise(resolve => setTimeout(resolve, 20));
  const second = push("refs/heads/main", base, theirs);
  await new Promise(resolve => setTimeout(resolve, 100));
  release();
  const [a, b] = await Promise.all([first, second]);
  assert.match(a.report[1]!, /^ng refs\/heads\/main checks failed/);
  assert.deepEqual(b.report, ["unpack ok", "ok refs/heads/main"], b.progress.join("\n"));
  assert.ok(b.progress.includes("effect-ci: waiting: README.md conflicts with the queue ahead; deciding when it lands"), b.progress.join("\n"));
  assert.deepEqual(history(), ["theirs", "base"]);
});

test("a push built on an older main is rebased onto main and lands", async t => {
  const { refs, commit, push, history, restore } = host();
  t.after(restore);
  assert.equal((await push("refs/heads/main", base, fresh)).report[1], "ok refs/heads/main");
  const behind = commit(base, { "behind.txt": 10 }, "behind");
  const result = await push("refs/heads/main", base, behind);
  assert.deepEqual(result.report, ["unpack ok", "ok refs/heads/main"], result.progress.join("\n"));
  assert.deepEqual(history(), ["behind", "fresh", "base"]);
  assert.notEqual(refs.get("refs/heads/main"), behind);
});

// `git push` of x, then of y on top of it seconds later: both saw the same main.
for (const when of ["before", "while", "after"] as const) for (const behind of [false, true])
  test(`two commits pushed one after the other land once each: the second enters the queue ${when} the first lands${behind ? ", which the host rebased" : ""}`, async t => {
    const { refs, created, commit, push, history, holdRuns, release, restore } = host();
    t.after(restore);
    const x = commit(base, { "x.txt": 20 }, "x"), y = commit(x, { "y.txt": 21 }, "y"), pushes: Array<ReturnType<typeof push>> = [];
    if (when === "before") holdRuns();
    if (behind) pushes.push(push("refs/heads/main", base, other));
    pushes.push(push("refs/heads/main", base, x));
    if (when === "after") await Promise.all(pushes);
    if (when === "before") await new Promise(resolve => setTimeout(resolve, 50));
    pushes.push(push("refs/heads/main", base, y));
    if (when === "before") { await new Promise(resolve => setTimeout(resolve, 50)); release(); }
    for (const result of await Promise.all(pushes)) assert.equal(result.report[1], "ok refs/heads/main", result.progress.join("\n"));
    assert.deepEqual(history(), ["y", "x", ...(behind ? ["other"] : []), "base"]);
    const head = refs.get("refs/heads/main")!;
    if (!behind) assert.equal(head, y, "the pushed commit itself");
    assert.ok(created.includes(queueRunId("walkthrough", "main", head)), "main got the commit its run checked");
    assert.deepEqual([...refs.keys()].filter(ref => ref.startsWith("refs/effect-ci/")), []);
  });

test("a push whose changes main already has leaves no candidate ref behind", async t => {
  const { refs, commit, push, history, restore } = host();
  t.after(restore);
  const x = commit(base, { "x.txt": 20 }, "x"), again = commit(base, { "x.txt": 20 }, "x again");
  for (const after of [other, x, again]) assert.equal((await push("refs/heads/main", base, after)).report[1], "ok refs/heads/main");
  assert.deepEqual(history(), ["x", "other", "base"]);
  assert.deepEqual([...refs.keys()].filter(ref => ref.startsWith("refs/effect-ci/")), []);
});

test("a push that holds only what the queue ahead has lands with it, or gets its own run when that fails", async t => {
  for (const fails of [false, true]) {
    const { refs, created, commit, push, history, holdRuns, release, restore } = host();
    t.after(restore);
    const x = commit(base, { "x.txt": 20 }, "x"), y = commit(x, { [fails ? "broken.txt" : "y.txt"]: 21 }, "y");
    holdRuns();
    const first = push("refs/heads/main", base, y);
    await new Promise(resolve => setTimeout(resolve, 50));
    const second = push("refs/heads/main", base, x);
    await new Promise(resolve => setTimeout(resolve, 50));
    release();
    const [a, b] = await Promise.all([first, second]);
    assert.equal(a.report[1]!.startsWith("ok"), !fails);
    assert.equal(b.report[1], "ok refs/heads/main", b.progress.join("\n"));
    assert.deepEqual(history(), fails ? ["x", "base"] : ["y", "x", "base"]);
    assert.ok(created.includes(queueRunId("walkthrough", "main", refs.get("refs/heads/main")!)));
    restore();
  }
});

test("non-fast-forward pushes and deleting main are refused before anything runs", async t => {
  const { refs, created, push, restore } = host();
  t.after(restore);
  assert.match((await push("refs/heads/main", fresh, squash)).report[1]!, /not a fast-forward/);
  assert.match((await push("refs/heads/main", base, stray)).report[1]!, /not a fast-forward/);
  assert.match((await push("refs/heads/main", base, zero)).report[1]!, /protected/);
  assert.equal(refs.get("refs/heads/main"), base);
  assert.deepEqual(created, []);
});

test("the host gets ready while storage takes the push: for main, the commit's queue; a preparation that fails or never ends changes nothing", async t => {
  const { push, prepareWith, refs, commit, restore } = host();
  t.after(restore);
  const asked: unknown[] = [], own = `refs/effect-ci/queue/main/${fresh}`;
  prepareWith(async (repo, _repository, landing) => { asked.push([repo, landing, refs.has(own)]); throw Error("the Object restarted"); });
  assert.deepEqual((await push("refs/heads/main", base, fresh)).report, ["unpack ok", "ok refs/heads/main"]);
  assert.deepEqual(asked, [["walkthrough", { branch: "main", commit: fresh }, false]], "before the commit is stored");
  const branch: unknown[] = [];
  prepareWith((_repo, _repository, landing) => { branch.push(landing); return new Promise(() => {}); });
  assert.deepEqual((await push("refs/heads/feature", zero, commit(fresh, { "a.txt": 2 }, "a"))).report, ["unpack ok", "ok refs/heads/feature"]);
  await push("refs/heads/feature", fresh, zero);
  assert.deepEqual(branch, [undefined], "a branch has no queue, and deleting one starts nothing");
});

test("a queue that wakes for a push loads its entries once, in turn, and saves nothing", async t => {
  const { environment, workflow, restore } = host();
  t.after(restore);
  const saves: QueueState[] = [];
  let loads = 0;
  const queue = new BranchQueue({ environment, workflow, repo: "walkthrough", branch: "main" },
    { load: async () => { loads++; await new Promise(resolve => setTimeout(resolve, 20)); return { entries: [], done: [] }; }, save: async state => { saves.push(structuredClone(state)); } });
  await queue.wake();
  assert.deepEqual([loads, saves.length], [1, 0]);
  const woken = queue.wake(), { id } = await queue.enqueue({ before: base, after: fresh });
  await Promise.all([woken, queue.wake()]);
  assert.equal(loads, 1);
  assert.equal((await queue.poll(id, 0)).lines[0], "queued for main: first in line");
});

test("a queue that woke for a push reads once where the branch is, and a commit that got there since stays", async t => {
  const { refs, created, queue, environment, commit, filesAt, holdRuns, restore } = host();
  t.after(restore);
  holdRuns();
  const main = queue("walkthrough", "main") as BranchQueue, get = environment.ARTIFACTS.get.bind(environment.ARTIFACTS);
  const checked = () => created.filter(id => id.includes("-queue-"));
  let looks = 0;
  environment.ARTIFACTS.get = (async (name: string) => {
    const artifacts = await get(name);
    return { ...artifacts, log: async (options: never) => { looks++; return artifacts.log(options); } };
  }) as unknown as typeof environment.ARTIFACTS.get;
  await main.wake();
  looks = 0;
  await main.enqueue({ before: base, after: fresh });
  assert.equal(looks, 0);

  // While the next push is on its way, two commits get there: one through the queue, one behind its back.
  const second = commit(fresh, { "second.txt": 2 });
  await main.wake();
  main.passed(checked()[0]!);
  await main.tick(true);
  assert.equal(refs.get("refs/heads/main"), fresh);
  await main.enqueue({ before: fresh, after: second });
  assert.equal(checked().length, 2, "checked once, on top of what landed");
  main.passed(checked()[1]!);
  await main.tick(true);
  assert.equal(refs.get("refs/heads/main"), second);
  const late = commit(second, { "late.txt": 4 }), behind = commit(second, { "raw.txt": 3 });
  await main.wake();
  refs.set("refs/heads/main", behind);
  const { id } = await main.enqueue({ before: second, after: late });
  main.passed(checked().at(-1)!);
  await main.tick(true);
  assert.equal(refs.get("refs/heads/main"), behind, "the pass was for another base");
  main.passed((await main.poll(id, 0)).runId!);
  await main.tick(true);
  assert.deepEqual(filesAt(refs.get("refs/heads/main")!).sort(), ["README.md", "fresh.txt", "late.txt", "raw.txt", "second.txt"]);
});

test("a commit that landed is answered before the queue's own ref of it is gone", async t => {
  const { push, answerWith, refs, left, leave, restore } = host();
  t.after(restore);
  answerWith(async ({ queue }) => ({ run: queue ? "queue-run" : "main-run", commit: base }));
  let go!: () => void;
  leave(new Promise(resolve => { go = resolve; }));
  const { report } = await push("refs/heads/main", base, fresh);
  assert.deepEqual(report, ["unpack ok", "ok refs/heads/main"]);
  assert.equal(refs.get("refs/heads/main"), fresh);
  const own = `refs/effect-ci/queue/main/${fresh}`;
  assert.ok(refs.has(own));
  go();
  await Promise.all(left);
  assert.ok(!refs.has(own));
});

test("a commit that failed is answered only once the queue's own ref of it is gone: pushed again, it gets a new one", async t => {
  const { push, commit, refs, left, leave, restore } = host();
  t.after(restore);
  leave(new Promise(resolve => setTimeout(resolve, 100)));
  const broken = commit(base, { "broken.txt": 9 }, "broken");
  const { report } = await push("refs/heads/main", base, broken);
  assert.match(report.join("\n"), /checks failed/);
  assert.ok(![...refs.keys()].some(ref => ref.startsWith("refs/effect-ci/queue/")));
  assert.equal(left.length, 0);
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

test("a branch's commit that no check would run for is answered in the push, with no run", async t => {
  const { created, push, answerWith, restore } = host();
  t.after(restore);
  answerWith(async ({ ref, revision }) => ref === "refs/heads/feature" && revision === fresh ? { run: "earlier-run", commit: base, reused: ["lint", "build"].map(check => ({ check, commit: base, why: "inputs unchanged" })), skipped: ["ship: skipped, only on main"] } : undefined);
  const { progress, report } = await push("refs/heads/feature", zero, fresh);
  assert.deepEqual(report, ["unpack ok", "ok refs/heads/feature"]);
  assert.deepEqual(progress.filter(line => /[✓⚡]/.test(line)), ["effect-ci: ⚡ lint: reused from bbbbbbb: inputs unchanged", "effect-ci: ⚡ build: reused from bbbbbbb: inputs unchanged",
    "effect-ci: ✓ feature 3333333: checks passed; ship: skipped, only on main: https://host.invalid/runs/earlier-run"]);
  assert.deepEqual(created, []);
});

test("a commit for main that no check would run for lands in the push, with no run in the queue or on main", async t => {
  const { created, push, answerWith, refs, tellCalls, restore } = host();
  t.after(restore);
  tellCalls();
  const reused = [{ check: "lint", commit: base, why: "only the commit id changed" }];
  answerWith(async ({ queue }) => ({ run: queue ? "queue-run" : "main-run", commit: base, why: "reused from bbbbbbb: only the commit id changed", reused: queue ? reused : [...reused, { check: "docs", commit: base, why: "inputs unchanged" }] }));
  const { progress, report } = await push("refs/heads/main", base, fresh);
  assert.deepEqual(report, ["unpack ok", "ok refs/heads/main"]);
  assert.equal(refs.get("refs/heads/main"), fresh);
  assert.deepEqual(progress.filter(line => /[✓⚡]/.test(line)).map(line => line.replace(/\(\d+\.\d s\)/, "(N s)")), [
    "effect-ci: ⚡ lint: reused from bbbbbbb: only the commit id changed", "effect-ci: ✓ 3333333: checks passed (N s): https://host.invalid/runs/queue-run", "effect-ci: ✓ main → 3333333 (N s)",
    // Only what this push hasn't said yet.
    "effect-ci: ⚡ docs: reused from bbbbbbb: inputs unchanged", "effect-ci: ✓ 3333333 on main: checks passed (N s)"]);
  assert.deepEqual(created, []);
  // What `ci push` sums up: also the check only main's run has, answered there (it said "reused 1" without docs).
  const said = JSON.parse(progress.find(line => line.startsWith(`effect-ci: ${callsLine}`))!.slice(`effect-ci: ${callsLine}`.length));
  assert.deepEqual(said.ran.steps.map(({ id, status, commit }: { id: string; status: string; commit?: string }) => `${id} ${status} ${commit}`), [`lint reused ${base}`, `docs reused ${base}`]);
});

test("a commit its queue run checked, with nothing left for main, says so and names no other commit", async t => {
  const { created, push, answerWith, restore } = host();
  t.after(restore);
  answerWith(async ({ queue }) => queue ? undefined : { run: "main-run", commit: base });
  const { progress } = await push("refs/heads/main", base, fresh);
  assert.equal(created.length, 1);
  assert.deepEqual(progress.filter(line => line.includes("on main: ")).map(line => line.replace(/\(\d+\.\d s\)/, "(N s)")), ["effect-ci: ✓ 3333333 on main: already passed in the queue (N s)"]);
});

test("a commit whose queue run ran a check sums up main's own check answered on main too, and the ran one once", async t => {
  const { created, push, answerWith, setEvents, tellCalls, restore } = host();
  t.after(restore);
  tellCalls();
  // The queue's run runs lint; main's run is answered: lint by that run, deploy by an earlier pass.
  setEvents(async (_id, cursor) => new Response(cursor === undefined ? `${JSON.stringify({ eventId: 1, type: "step_completed", timestamp: 1, stepName: `${checkEndStep("lint")}-1`, output: { check: "lint", result: "passed" } })}\n` : ""));
  answerWith(async ({ queue }) => queue ? undefined : { run: "main-run", commit: base, reused: [{ check: "lint", commit: fresh, why: "already passed in the queue" }, { check: "deploy", commit: base, why: "inputs unchanged" }] });
  const { progress } = await push("refs/heads/main", base, fresh);
  assert.equal(created.length, 1);
  assert.ok(progress.some(line => line.includes("⚡ deploy: reused from bbbbbbb: inputs unchanged")), progress.join("\n"));
  const said = JSON.parse(progress.find(line => line.startsWith(`effect-ci: ${callsLine}`))!.slice(`effect-ci: ${callsLine}`.length));
  assert.deepEqual(said.ran.steps.map(({ id, status }: { id: string; status: string }) => `${id} ${status}`), ["lint ran", "deploy reused"]);
});

test("a commit that passed on its branch lands saying that, not that nothing changed", async t => {
  const { push, answerWith, restore } = host();
  t.after(restore);
  answerWith(async ({ queue }) => queue ? { run: "branch-run", commit: base, why: "already passed on retitle" } : { run: "main-run", commit: base, why: "already passed in the queue" });
  const { progress } = await push("refs/heads/main", base, fresh);
  assert.deepEqual(progress.filter(line => line.includes("already")).map(line => line.replace(/\(\d+\.\d s\)/, "(N s)")),
    ["effect-ci: ✓ 3333333: already passed on retitle (N s): https://host.invalid/runs/branch-run", "effect-ci: ✓ 3333333 on main: already passed in the queue (N s)"]);
});

test("a push whose check a newer commit took over ends as superseded; with a failed check too, as failed", async t => {
  const { push, setEvents, restore } = host();
  t.after(restore);
  const said = "effect-ci: superseded by afdd4f6: 'a/input.txt' changed, cancelled; the run for afdd4f6 reruns it\n";
  const error = (stepId: string, exitCode: number, stderr: string) => ({ message: `Command failed (${exitCode}): run\n${stderr}\n[effect-ci-command-error-v1]${JSON.stringify({ stepId, exitCode, output: { stdout: "", stderr } })}` });
  const end = (check: string, output: object) => ({ type: "step_completed", stepName: `${checkEndStep(check)}-1`, output: { check, ...output } });
  const lines = async (branch: string, ...events: object[]) => {
    setEvents(async (_id, cursor) => new Response(cursor === undefined ? events.map((event, n) => `${JSON.stringify({ eventId: n + 1, ...event })}\n`).join("") : ""));
    return (await push(`refs/heads/${branch}`, zero, broken)).progress.map(line => line.replace(/^effect-ci: /, "")).slice(1, -1).filter(line => !/^CI /.test(line));
  };
  const a = end("check-a", { result: "cancelled", why: "superseded by afdd4f6: 'a/input.txt' changed" }), label = broken.slice(0, 7);
  assert.deepEqual(await lines("quick", a, end("check-b", { result: "passed" }), { type: "workflow_errored", error: error("check-a", 130, said) }),
    ["↷ check-a: cancelled, superseded by afdd4f6: 'a/input.txt' changed", "✓ check-b: ran", `↷ quick ${label}: superseded by afdd4f6`]);
  const both = await lines("other", a, end("check-b", { result: "failed", failure: { exitCode: 1, lines: ["broken"], target: "checkB" } }), { type: "workflow_errored", error: error("check-b", 1, "broken") });
  assert.equal(both.at(-1), `✗ other ${label}: checks failed: check-b`, "then that it is stored");
});

test("a push straight to Artifacts' main is taken back, then lands when its run passes", async t => {
  const { refs, states, params, workflow, dispatch, environment, index, restore } = host();
  t.after(restore);
  states.set(queueRunId("walkthrough", "main", fresh), "running");
  const dispatched = await dispatch(fresh);
  assert.equal(refs.get("refs/heads/main"), base, "main is back where it was");
  assert.equal(refs.get(queueRef("main", fresh)), fresh, "the commit waits on its candidate ref");
  assert.equal("gated" in dispatched && dispatched.gated, true);
  // The take-back's own event (fresh → base) is the host's move: it starts nothing.
  assert.deepEqual(await dispatchArtifactsPush({ type: "cf.artifacts.repo.pushed", source: { namespace: "acme-ci", repoName: "walkthrough" },
    payload: { ref: "refs/heads/main", before: fresh, after: base } }, environment, workflow, index), { skipped: "the host's own move" });
  // Another run of the commit (its push to a branch) lands nothing: only its MergeQueue run does.
  assert.equal(await landPendingMerge(environment, index, "walkthrough", fresh, workflow, {}), null);
  states.set(queueRunId("walkthrough", "main", fresh), "complete");
  assert.equal((await landPendingMerge(environment, index, "walkthrough", fresh, workflow, { queue: { base: "main" } }))?.moved, "ok");
  assert.equal(refs.get("refs/heads/main"), fresh);
  assert.deepEqual(params.get(landedRunId("walkthrough", "main", fresh)), { ref: "refs/heads/main" }, "landed: main's own run");
  assert.equal(refs.has(queueRef("main", fresh)), false);
  // Files that passed only on a branch don't vouch for main: main runs its own steps.
  const squashed = await dispatch(squash);
  assert.equal("gated" in squashed && squashed.gated, true);
});

for (const meanwhile of ["nothing", "a commit it is on top of"]) test(`a commit pushed straight to Artifacts still lands, and main's own run starts, when one storage call after its checks fails; landed meanwhile: ${meanwhile}`, async () => {
  // The first of its landing's calls fails, then the second, until a try makes fewer calls.
  let failed = true;
  for (let nth = 1; failed; nth++) {
    const { refs, params, commit, dispatch, environment, index, workflow, restore } = host();
    const { ARTIFACTS } = environment as unknown as { ARTIFACTS: { get: (repo: string) => Promise<unknown> } }, get = ARTIFACTS.get;
    try {
      const raw = commit(fresh, { "raw.txt": 9 });
      await dispatch(raw);
      if (meanwhile !== "nothing") refs.set("refs/heads/main", fresh);
      let call = 0;
      failed = false;
      ARTIFACTS.get = async repo => { if (++call === nth) { failed = true; throw Error("Artifacts 500"); } return get(repo); };
      const land = () => landPendingMerge(environment, index, "walkthrough", raw, workflow, { queue: { base: "main" } });
      // As its Workflow step does: tried again after an error.
      await land().catch(land);
      assert.equal(refs.get("refs/heads/main"), raw, `call ${nth}`);
      assert.ok(params.has(landedRunId("walkthrough", "main", raw)), `main's own run, call ${nth}`);
    } finally { restore(); }
    assert.ok(nth < 20);
  }
});

test("a used budget: no new checks start, whatever started lands, and the same push works once it is raised", async t => {
  const { refs, created, push, pushAll, index, holdRuns, release, restore } = host();
  t.after(restore);
  let used = 41;
  index.budgetNotice = async () => budgetNotice({ budget: 50, used, since: 0, resets: Date.UTC(2027, 0, 4) });
  holdRuns();
  const queued = push("refs/heads/main", base, fresh);
  while (!created.length) await new Promise(resolve => setTimeout(resolve, 1));
  // The budget is used while that commit is being checked.
  used = 50;
  const started = created.length, feature = "refs/heads/feature";
  const refused = await push(feature, zero, other);
  assert.deepEqual(refused.report, ["unpack ok", `ng ${feature} this month's $50 budget is used`]);
  assert.deepEqual(refused.progress, ["effect-ci: ✗ not run: this month's $50 budget is used (the host's own estimate, not Cloudflare's bill). It resets Jan 4.", "effect-ci: Change: ci setup --name effect-ci --budget 100    (or: --budget off)"]);
  assert.deepEqual((await push("refs/heads/main", base, other)).report, ["unpack ok", "ng refs/heads/main this month's $50 budget is used"]);
  assert.equal(created.length, started);
  assert.deepEqual([...refs.keys()].filter(ref => ref === feature || ref === queueRef("main", other)), [], "nothing moved or was parked");

  // What starts no run isn't refused or lectured; --atomic is all or nothing.
  assert.deepEqual(await push("refs/tags/v1", zero, base), { progress: [], report: ["unpack ok", "ok refs/tags/v1"] });
  assert.deepEqual(await push("refs/tags/v1", base, zero), { progress: [], report: ["unpack ok", "ok refs/tags/v1"] });
  const atomic = await pushAll([["refs/tags/v2", zero, base], [feature, zero, other]], "atomic");
  assert.deepEqual(atomic.report, ["unpack ok", "ng refs/tags/v2 atomic push failure", `ng ${feature} this month's $50 budget is used`]);
  assert.equal(refs.has("refs/tags/v2"), false);

  release();
  const landed = await queued;
  assert.deepEqual(landed.report, ["unpack ok", "ok refs/heads/main"], "the queued commit still lands");
  assert.equal(landed.progress[0], "effect-ci: $41.00 of this month's $50 budget is used (the host's own estimate, not Cloudflare's bill). At $50 no new checks start until Jan 4.");
  assert.ok(created.includes(landedRunId("walkthrough", "main", fresh)), "and main's own run starts");

  used = 10;
  assert.deepEqual((await push(feature, zero, other)).report, ["unpack ok", `ok ${feature}`]);
  // A host that can't read its budget goes on working.
  index.budgetNotice = async () => { throw Error("Durable Object reset"); };
  assert.deepEqual((await push("refs/heads/feature-2", zero, other)).report, ["unpack ok", "ok refs/heads/feature-2"]);
});

test("updateRef reads Artifacts' report: ok, or the reason it refused", async () => {
  const report = (text: string) => (async () => new Response(text)) as unknown as typeof fetch;
  assert.equal(await updateRef(remote, "t", "refs/heads/main", base, squash, report("000eunpack ok\n0017ok refs/heads/main\n0000")), "ok");
  assert.equal(await updateRef(remote, "t", "refs/heads/main", base, squash, report("000eunpack ok\n0021ng refs/heads/main stale ref\n0000")), "stale ref");
});

test("git push of a failing branch prints what failed, not only that it failed", async t => {
  const { push, restore } = host();
  t.after(restore);
  const { progress } = await push("refs/heads/feature", zero, broken);
  const failed = progress.findIndex(line => line.includes("checks failed"));
  assert.ok(failed > 0, progress.join("\n"));
  assert.ok(progress.slice(0, failed).some(line => line.includes("✖ queue race: broken on purpose")), progress.join("\n"));
});

// #839: the remote output repeated each check's error: once from its step's event, again from the run's error.
test("git push of a failing branch prints each failure once", async t => {
  const { push, setEvents, restore } = host();
  t.after(restore);
  // The check's step fails with the same error the run then fails with.
  const failure = { version: 1, stepId: "test", exitCode: 1, output: { stdout: "✔ counter works\n✖ queue race: broken on purpose\n", stderr: "" } };
  setEvents(async () => new Response(`${JSON.stringify({ eventId: 1, type: "step_failed", stepName: "test",
    error: { message: `[effect-ci-command-error-v1]${JSON.stringify(failure)}` } })}\n`));
  const { progress } = await push("refs/heads/feature", zero, broken);
  assert.equal(progress.filter(line => line.includes("✖ queue race: broken on purpose")).length, 1, progress.join("\n"));
});

test("a step's output drops pnpm's progress chatter, keeping what it said", () => {
  const stdout = "Progress: resolved 1, reused 0, downloaded 0, added 0\rProgress: resolved 812, reused 790, downloaded 22, added 812, done\n" +
    "Packages: +812\n++++++++++++++++++++++++++++++++\nProgress: resolved 812, reused 790, downloaded 22, added 812, done\n" +
    "dependencies:\n+ effect 3.19.0\nDone in 4.2s\n✔ counter works\n";
  assert.deepEqual(eventLines({ type: "step_completed", output: { stdout } }), ["dependencies:", "+ effect 3.19.0", "Done in 4.2s", "✔ counter works"]);
});

// The bridge's main push on 58f1fda printed only "✗ main was not updated": a busy run's event stream
// never goes quiet, so the queue heard the failure first and stopped the push's follower before it
// read the run's error.
test("git push to main of a commit that fails while its run streams: Git hears what failed before 'not updated'", async t => {
  const { push, queue, release, holdRuns, setEvents, pollEvery, restore } = host();
  t.after(restore);
  pollEvery(50); // Long enough that events every millisecond never look quiet.
  let n = 0, ended = false;
  setEvents(async () => new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      const timer = setInterval(() => {
        if (ended) clearInterval(timer);
        try { controller.enqueue(new TextEncoder().encode(`${JSON.stringify({ eventId: ++n, ...(ended ? { type: "workflow_errored" } : { type: "step_started", stepName: "busy" }) })}\n`)); }
        catch { clearInterval(timer); }
      }, 1);
    },
    cancel() {},
  })));
  holdRuns();
  const pushed = push("refs/heads/main", base, broken);
  await new Promise(resolve => setTimeout(resolve, 50));
  release();
  // The queue looks up the run's state, and knows before the run's own events say it.
  while (await (queue("walkthrough", "main") as BranchQueue).pending()) await new Promise(resolve => setTimeout(resolve, 5));
  setTimeout(() => { ended = true; }, 100);
  const { progress } = await pushed;
  const refused = progress.findIndex(line => line.includes("was not updated"));
  assert.ok(refused > 0 && progress.slice(0, refused).some(line => line.includes("✖ queue race: broken on purpose")), progress.join("\n"));
});

test("a failed command streams its output to the pusher, not its JSON or npm's chatter", () => {
  const error = { version: 1, stepId: "project workflow", exitCode: 1,
    output: { stdout: "✔ counter works\n✖ queue race: broken on purpose\nℹ fail 1\n", stderr: "npm warn peer effect\nnpm notice New major version\nError [CI_COMMAND_FAILED]: vp run test\n" } };
  const lines = eventLines({ type: "step_failed", error: { message: `[effect-ci-command-error-v1]${JSON.stringify(error)}\n    at run (worker.js:1)` } });
  assert.deepEqual(lines, ["project workflow failed (exit 1)", "Error [CI_COMMAND_FAILED]: vp run test", "✔ counter works", "✖ queue race: broken on purpose", "ℹ fail 1", "    at run (worker.js:1)"]);
});

test("a failed command shows its output, not the text of its script", () => {
  const error = { version: 1, stepId: "test", command: "(\nif [ -d node_modules ]; then\n  exit 0\nfi\npnpm install\n)", exitCode: 1,
    output: { stdout: "", stderr: "ERR_PNPM_OUTDATED_LOCKFILE\n" } };
  const message = `Command failed (1): ${error.command}\n${error.output.stderr}\n[effect-ci-command-error-v1]${JSON.stringify(error)}`;
  assert.deepEqual(eventLines({ type: "step_errored", error: { message } }), ["test failed (exit 1)", "ERR_PNPM_OUTDATED_LOCKFILE"]);
});

test("a command that stopped to ask the host for approval prints nothing: the host's request follows", () => {
  const stderr = `${CIInternal.approvalRequestMarker}{"stepId":"deploy","title":"Ship it?","summary":"Lint and build passed.","key":"b4ae37692372b243"}\n` +
    "Error [CI_APPROVAL_UNAVAILABLE]: No approval handler is available for deploy\n";
  const error = { version: 1, stepId: "project workflow", command: "effect-ci run", cwd: "/workspace", exitCode: 4,
    output: { stdout: "✓ lint\n✓ build\n", stderr, truncated: false } };
  const message = `Command failed (4): effect-ci run\n${stderr}\n[effect-ci-command-error-v1]${JSON.stringify(error)}`;
  assert.deepEqual(eventLines({ type: "step_failed", error: { message } }), []);
});

test("three checks that say the tracer can't start in this image: the push says it once", async t => {
  const { push, setEvents, restore } = host();
  t.after(restore);
  setEvents(async () => new Response([1, 2, 3].map(eventId => `${JSON.stringify({ eventId, type: "step_completed", output: {
    stdout: `ran check ${eventId}`, stderr: "[12:00:00.000] WARN (#7): not reused: the tracer can't start in this image" } })}\n`).join("")));
  const { progress } = await push("refs/heads/feature", zero, fresh);
  assert.equal(progress.filter(line => line.includes("the tracer can't start in this image")).length, 1, progress.join("\n"));
  assert.equal(progress.filter(line => line.includes("ran check")).length, 3, progress.join("\n"));
});

test("git push of a run that already ended before the push followed it still prints its output", async t => {
  const { push, setEvents, restore } = host();
  t.after(restore);
  // The run ends at once (not held): a busy host's push only gets to follow it afterwards.
  setEvents(async () => new Response(`${JSON.stringify({ eventId: 1, type: "step_completed", output: { stdout: "MergeQueue into main" } })}\n`));
  const { progress } = await push("refs/heads/feature", zero, fresh);
  const passed = progress.findIndex(line => line.includes("checks passed"));
  assert.ok(passed > 0, progress.join("\n"));
  assert.ok(progress.slice(0, passed).some(line => line.endsWith("MergeQueue into main")), progress.join("\n"));
});

test("a push says how each check ended, once, and a failed run names every check that failed it", async t => {
  const { push, setEvents, restore } = host();
  t.after(restore);
  let n = 0;
  const end = (check: string, output: object, image = "") => `${JSON.stringify({ eventId: ++n, type: "step_completed", stepName: `${image}${checkEndStep(check)}-1`, output: { check, ...output } })}\n`;
  const body = end("lint", { result: "reused", commit: "7ffcb8d1".repeat(5), why: "only the commit id changed" }) + end("build", { result: "passed", dependencies: "ready", because: { reason: "inputs-changed", files: ["src/App.tsx"] } }) + end("types", { result: "passed", because: { reason: "no-earlier-pass" } }) +
    end("docs", { result: "passed", because: { reason: "superseded", name: "9aee5cb" } }) +
    end("test 1 of 2", { result: "failed", dependencies: "installed", why: "no image has these dependencies yet",
      failure: { exitCode: 1, lines: [" FAIL  src/a.test.ts > adds", "✗ 1 of 9 failed"], target: "testOne" } }) + end("spelling", { result: "failed", optional: true }) +
    end("test 2 of 2", { result: "failed", dependencies: "ready" }, "image-0a1b:") + end("deploy", { result: "cancelled", why: "build failed" });
  setEvents(async (_id, cursor) => new Response(cursor === undefined ? body : ""));
  const { progress } = await push("refs/heads/feature", zero, broken);
  const said = progress.map(line => line.replace(/^effect-ci: /, ""));
  assert.deepEqual(said.filter(line => /^[✓×↷⚡] /u.test(line)), ["⚡ lint: reused from 7ffcb8d: only the commit id changed", "✓ build: ran, src/App.tsx changed, dependencies ready", "✓ types: ran, no earlier pass it may reuse",
    "✓ docs: ran, its run on 9aee5cb was superseded", "× test 1 of 2: failed (exit 1)", "× spelling: failed (optional)",
    "× test 2 of 2: failed", "↷ deploy: cancelled, build failed"]);
  // What failed, how to see the rest, and apart from both, where its dependencies came from.
  const at = said.indexOf("× test 1 of 2: failed (exit 1)");
  assert.deepEqual(said.slice(at + 1, at + 5), ["   FAIL  src/a.test.ts > adds", "  ✗ 1 of 9 failed", "  Everything it prints: ci run testOne",
    "  dependencies installed: no image has these dependencies yet"]);
  assert.match(said.at(-4)!, /^CI [\d.]+ s · ci profile/);
  assert.deepEqual(said.slice(-3), [`✗ feature ${broken.slice(0, 7)}: checks failed: test 1 of 2, test 2 of 2`, "  test 1 of 2: FAIL  src/a.test.ts > adds", "feature is stored all the same: its checks run after the push"]);
  assert.equal(said.filter(line => line.startsWith("✗")).length, 1);
});

test("a failed check's output is shown once, and the end names its first error", async t => {
  const { push, setEvents, restore } = host();
  t.after(restore);
  const error = "src/index.ts(13,54): error TS2322: Type 'Date' is not assignable to type 'string'.", ended = "Error [CI_COMMAND_FAILED]: Command failed (2): npm run typecheck";
  // As a run ends: its own error is its first failed check's, as the Container printed it.
  const output = { stderr: `  typecheck │ npm warn Unknown env config "store-dir".\n${ended}\n`, stdout: `▸ typecheck  $ npm run typecheck\n  typecheck │ > tsc --noEmit\n  typecheck │ ${error}\n` };
  const run = { type: "workflow_errored", error: { message: `Command failed (105): ci run\n[effect-ci-command-error-v1]${JSON.stringify({ stepId: "typecheck", exitCode: 105, output })}` } };
  const end = { type: "step_completed", stepName: `${checkEndStep("typecheck")}-1`, output: { check: "typecheck", result: "failed", failure: { exitCode: 2, lines: [ended, "> tsc --noEmit", error], target: "typecheck" }, debug: { command: "ci ssh typecheck" } } };
  const said = async (branch: string, ...events: object[]) => {
    setEvents(async (_id, cursor) => new Response(cursor === undefined ? events.map((event, n) => `${JSON.stringify({ eventId: n + 1, ...event })}\n`).join("") : ""));
    return (await push(`refs/heads/${branch}`, zero, broken)).progress.map(line => line.replace(/^effect-ci: /, "")).filter(line => !/^CI /.test(line));
  };
  const [started, ...rest] = await said("feature", end, run);
  // Its page on the host first, then with the failure the commands for this computer and for that machine.
  assert.match(started!, /^feature [0-9a-f]{7}: run https:\/\/\S+\/runs\/\S+$/);
  assert.deepEqual(rest, ["× typecheck: failed (exit 2)", `  ${ended}`, "  > tsc --noEmit", `  ${error}`, "  Everything it prints: ci run typecheck", "  look inside: ci ssh typecheck",
    `✗ feature ${broken.slice(0, 7)}: checks failed: typecheck`, `  typecheck: ${error}`, "feature is stored all the same: its checks run after the push"]);
  // No check said how it ended, such as a run that couldn't start any: the run's own error is all there is.
  const alone = await said("other", run);
  assert.equal(alone.filter(line => line.includes(error)).length, 1, alone.join("\n"));
  assert.ok(!alone.some(line => line.includes("npm warn")), alone.join("\n"));
});

test("the first error of a failed check is its tool's own, not that a command failed", () => {
  const ended = "Error [CI_COMMAND_FAILED]: Command failed (1): npm test";
  for (const [said, ...lines] of [
    ["src/a.ts(1,7): error TS2322: no", "npm error Lifecycle script `typecheck` failed with error:", "npm error code 2", "src/a.ts(1,7): error TS2322: no"],
    ["Error: DATABASE_URL is not set", "file:///app/run.mjs:1", "Error: DATABASE_URL is not set"],
    [ended, "Found 2 warnings"],
  ]) assert.equal(firstError([ended, ...lines]), said);
});

test("a push says once that its Containers are still starting, and nothing about quick starts", async t => {
  const { push, holdRuns, release, setEvents, restore } = host();
  t.after(restore);
  holdRuns();
  let n = 0;
  const event = (type: string, stepName: string) => `${JSON.stringify({ eventId: ++n, type, stepName })}\n`;
  let later: ReturnType<typeof setTimeout> | undefined;
  const slow = ["lint", "test 1 of 2", "test 2 of 2", "build"].map(check => `image-0a1b:start:${JSON.stringify(check)}-1`);
  setEvents(async () => new Response(new ReadableStream<Uint8Array>({
    cancel() { clearTimeout(later); },
    start(controller) {
      const send = (...lines: string[]) => controller.enqueue(new TextEncoder().encode(lines.join("")));
      send(event("step_started", 'start:"quick"-1'), event("step_completed", 'start:"quick"-1'), event("step_started", 'command:["lint",1]-1'),
        ...slow.map(name => event("step_started", name)));
      later = setTimeout(() => send(event("step_started", 'start:"docs"-1')), 300);
    },
  })));
  const pushing = push("refs/heads/feature", zero, fresh);
  await new Promise(resolve => setTimeout(resolve, 900));
  release();
  const { progress } = await pushing;
  assert.deepEqual(progress.filter(line => /Containers? starting/.test(line)).map(line => line.replace(/^effect-ci: /, "")),
    ["4 Containers starting: lint, test 1 of 2, test 2 of 2 and 1 more", "Container starting: docs"]);
});

/** The host's /runs/<id>/events while a run is held: one step's output at a time, until it ends. */
const liveEvents = (states: Map<string, string>) => async (id: string, cursor?: number) => {
  let n = cursor ?? 0;
  return new Response(new ReadableStream({
    async pull(controller) {
      await new Promise(resolve => setTimeout(resolve, 30));
      if (!states.get(id)!.startsWith("running")) return controller.close();
      n++;
      controller.enqueue(new TextEncoder().encode(`${JSON.stringify({ eventId: n, type: "step_completed", output: { stdout: `check ${n} passed` } })}\n`));
    },
  }));
};

test("git push to protected main streams its run's output while the run goes, then lands", async t => {
  const { push, holdRuns, release, setEvents, states, refs, restore } = host();
  t.after(restore);
  holdRuns();
  setEvents(liveEvents(states));
  const seen: string[] = [];
  const pushing = push("refs/heads/main", base, fresh, line => seen.push(line));
  await new Promise(resolve => setTimeout(resolve, 500));
  assert.ok(seen.some(line => line.includes("check 1 passed")), "the run's output arrives before it ends");
  release();
  const { report, progress } = await pushing;
  assert.deepEqual(report, ["unpack ok", "ok refs/heads/main"], progress.join("\n"));
  assert.equal(refs.get("refs/heads/main"), fresh);
});

test("a stream that breaks off once its run is over: the push reads the rest from another one", async t => {
  const { push, holdRuns, release, setEvents, pollEvery, restore } = host();
  t.after(restore);
  holdRuns();
  pollEvery(200);
  const line = (eventId: number, stdout: string) => new TextEncoder().encode(`${JSON.stringify({ eventId, type: "step_completed", output: { stdout } })}\n`);
  setEvents(async (_id, cursor) => cursor === undefined ? new Response(new ReadableStream({ start(controller) {
    controller.enqueue(line(1, "before the break"));
    // After the first quiet time, in which the push asks and hears that the run is over.
    setTimeout(() => controller.error(Error("cut")), 300);
  } })) : new Response(line(2, "after the break")));
  setTimeout(release, 100);
  const { progress } = await push("refs/heads/other", zero, broken);
  assert.deepEqual(progress.filter(said => said.includes("the break")), ["effect-ci: before the break", "effect-ci: after the break"], progress.join("\n"));
});

test("the run's last event ends the push at once, though its stream stays open", async t => {
  const { push, holdRuns, setEvents, pollEvery, restore } = host();
  t.after(restore);
  const last = { completed: { type: "workflow_completed", output: { nodes: [] } }, errored: { type: "workflow_errored", error: { message: "queue race: broken on purpose" } } };
  for (const [name, event, says] of [["feature", last.completed, "✓ feature 3333333: checks passed"], ["other", last.errored, "✗ other 3333333: checks failed"]] as const) {
    // The instance itself still reads running, as it can for a moment.
    holdRuns();
    pollEvery(60_000);
    setEvents(async () => new Response(new ReadableStream({ start(controller) {
      for (const one of [{ eventId: 1, type: "step_completed", output: { stdout: "check 1 passed" } }, { eventId: 2, ...event }]) controller.enqueue(new TextEncoder().encode(`${JSON.stringify(one)}\n`));
    } })));
    const { progress } = await push(`refs/heads/${name}`, zero, fresh);
    assert.ok(progress.includes("effect-ci: check 1 passed") && progress.includes(`effect-ci: ${says}`), progress.join("\n"));
    assert.equal(progress.filter(line => line.includes("broken on purpose")).length, name === "other" ? 1 : 0);
  }
});

test("a run whose event stream has nothing yet: the push waits for it and hears how it ended", async t => {
  const { push, holdRuns, release, restore } = host();
  t.after(restore);
  // Every events request ends at once, empty: the run is quiet (a long build, an image).
  holdRuns();
  const pushing = push("refs/heads/feature", zero, fresh);
  await new Promise(resolve => setTimeout(resolve, 300));
  release();
  const { progress, report } = await pushing;
  assert.deepEqual(report, ["unpack ok", "ok refs/heads/feature"]);
  assert.ok(progress.some(line => line.includes("feature 3333333: checks passed")), progress.join("\n"));
});

test("a quiet push stream says it's still running, so idle networks don't cut it", t => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"] });
  // A step at a time: one long tick runs every timer with the clock already at its end.
  const pass = (seconds: number) => { for (let at = 0; at < seconds; at += 10) t.mock.timers.tick(10_000); };
  const lines: string[] = [];
  const quiet = keepalive(line => lines.push(line), 30_000);
  // Talking keeps it quiet: no keepalive while lines come faster than `every`.
  for (let i = 0; i < 5; i++) { quiet.progress(`line ${i}`); pass(20); }
  assert.deepEqual(lines, ["line 0", "line 1", "line 2", "line 3", "line 4"]);
  // Silence: a "still running" line every `every` ms.
  pass(70);
  assert.deepEqual(lines.slice(5), ["still running (1m50s)", "still running (2m20s)", "still running (2m50s)"]);
  quiet.stop();
  pass(120);
  assert.equal(lines.length, 8, "stop() ends the keepalives");
});

test("a pushed approval with no summary still prompts, with the title alone", () => {
  const approval = pushApprovalOf({ type: "step_completed", stepName: "approval:request:ship", output: { approval: {
    requestId: "r1", stepId: "deploy", title: "Ship it?", summary: "", path: "runs/run-1/approvals/r1" } } }, "https://host.example/runs/run-1");
  assert.ok(approval);
  assert.deepEqual(approvalLines(approval).slice(0, 2), ["⏸ Approval requested: Ship it?", "  Run: https://host.example/runs/run-1"]);
});

test("the push gate calls the merge queue again after the runtime's internal error, and only then", async () => {
  const { retryInternal } = await import("./git-endpoint.ts");
  let calls = 0;
  assert.equal(await retryInternal(async () => { if (++calls < 3) throw new Error("internal error; reference = abc"); return "ok"; }, 1), "ok");
  assert.equal(calls, 3);
  calls = 0;
  await assert.rejects(retryInternal(async () => { calls++; throw new Error("the merge queue lost this push"); }, 1), /lost this push/);
  assert.equal(calls, 1);
  calls = 0;
  await assert.rejects(retryInternal(async () => { calls++; throw new Error("internal error; reference = x"); }, 1, 3), /internal error/);
  assert.equal(calls, 3);
});

test("a request to storage waits only for what it needs, and its handle closes once its token came", async t => {
  const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
  let made = 0, closed = 0, refuseEarly = false;
  const began: string[] = [];
  const open = async () => {
    let usable = true, known = false;
    const call = async <A>(name: string, answer: () => A) => { began.push(name); if (!usable) throw Error(`${name} on a closed handle`); await wait(40); return answer(); };
    return {
      info: () => call("info", () => { known = true; return { remote: "https://storage.invalid/app.git", defaultBranch: "main" }; }),
      createToken: (scope: string, seconds: number) => {
        const early = !known;
        return call(`createToken ${scope} ${seconds}`, () => { if (refuseEarly && early) throw Error("not yet"); return { plaintext: `token-${made++}` }; });
      },
      [Symbol.dispose]() { usable = false; closed++; },
    };
  };
  const real = globalThis.fetch;
  t.after(() => { globalThis.fetch = real; });
  globalThis.fetch = (async (_url: string, init: RequestInit) => { began.push(`fetch ${init.method}`); return new Response("0000"); }) as typeof fetch;
  const ask = async (path: string, init: RequestInit = {}) => {
    began.length = 0; closed = 0;
    const response = await gitEndpoint(new Request(`https://host.invalid/git/app.git${path}`, init), { environment: { ARTIFACTS: { get: open } as unknown as Artifacts },
      workflow: {} as never, runUrl: id => id, events: async () => new Response(""), queue: () => { throw Error("no queue"); } });
    const answered = [...began];
    await response.arrayBuffer();
    assert.equal(closed, answered.length ? 1 : 0, "its handle closed");
    return { status: response.status, answered };
  };
  for (const early of [false, true]) {
    refuseEarly = early;
    const again = early ? ["createToken write 60"] : [];
    assert.deepEqual(await ask("/info/refs?service=git-receive-pack"), { status: 200, answered: ["createToken write 60", "info", ...again, "fetch GET"] });
  }
  refuseEarly = false;
  assert.deepEqual(await ask("/git-upload-pack", { method: "POST", body: "0000" }), { status: 200, answered: ["createToken read 600", "info", "fetch POST"] });
  // Git's empty request before a large push asks storage nothing.
  assert.deepEqual(await ask("/git-receive-pack", { method: "POST", body: "0000", headers: { "content-length": "4" } }), { status: 200, answered: [] });
});

test("the upload uses the token its own push just got: that pusher's, on that repository, once, and not for long", async t => {
  let made = 0, now = Date.now();
  const used: Array<string | null> = [], named: string[] = [], real = { fetch: globalThis.fetch, now: Date.now };
  t.after(() => { globalThis.fetch = real.fetch; Date.now = real.now; });
  Date.now = () => now;
  const ref = "refs/heads/feature", line = `ok ${ref}\n`;
  globalThis.fetch = (async (_url: string, init: RequestInit) => {
    if (init.method === "POST") used.push(new Headers(init.headers).get("authorization"));
    return new Response(`000eunpack ok\n${(line.length + 4).toString(16).padStart(4, "0")}${line}0000`);
  }) as typeof fetch;
  const get = async () => ({ info: async () => ({ remote: "https://storage.invalid/app.git", defaultBranch: "main" }), createToken: async () => ({ plaintext: `token-${++made}` }), [Symbol.dispose]() {} });
  const ask = async (path: string, init: RequestInit, authorization = "Basic one", repo = "app") => (await gitEndpoint(new Request(`https://host.invalid/git/${repo}.git${path}`, { ...init, headers: { authorization, ...init.headers } }),
    { environment: { ARTIFACTS: { get } as unknown as Artifacts }, workflow: {} as never, runUrl: id => id, events: async () => new Response(""), queue: () => { throw Error("no queue"); },
      calls: { time: (_where: string, name: string, work: () => unknown) => { named.push(name); return work(); }, log() {} } as never })).arrayBuffer();
  const refs = (...of: string[]) => ask("/info/refs?service=git-receive-pack", {}, ...of);
  // Deletes a branch: nothing runs.
  const command = `${"a".repeat(40)} ${zero} ${ref}\0 report-status`, body = `${(command.length + 4).toString(16).padStart(4, "0")}${command}0000`;
  const upload = async (size = body.length, ...of: string[]) => { await ask("/git-receive-pack", { method: "POST", body, headers: { "content-length": String(size) } }, ...of); return used.at(-1); };

  await refs();
  assert.equal(await upload(), "Bearer token-1");
  assert.equal(await upload(), "Bearer token-2", "only once");
  assert.equal(named.filter(name => name === "reused the push's token").length, 1, "the host's log says so");
  await refs();
  assert.equal(await upload(body.length, "Basic two"), "Bearer token-4", "another pusher");
  assert.equal(await upload(body.length, "Basic one", "other"), "Bearer token-5", "another repository");
  assert.equal(await upload(2_000_000), "Bearer token-6", "a large upload may take longer than the token lives");
  await refs();
  now += 16_000;
  assert.equal(await upload(), "Bearer token-8", "too late");
});

test("the host offers `quiet`, which Artifacts doesn't, so that Git says when nobody watches a push", () => {
  // Artifacts' own answer (2026-12-23), with another commit id.
  const id = "a".repeat(40), able = "agent=gitty/1.0 object-format=sha1 report-status report-status-v2 delete-refs atomic ofs-delta side-band side-band-64k symref=HEAD:refs/heads/main";
  const answer = (able: string) => Buffer.concat([pkt("# service=git-receive-pack\n"), Buffer.from("0000"), pkt(`${id} HEAD\0${able}\n`), pkt(`${id} refs/heads/main\n`), Buffer.from("0000")]).toString();
  const offered = (text: string) => Buffer.from(offerQuiet(Buffer.from(text))).toString();
  assert.equal(offered(answer(able)), answer(`${able} quiet`));
  assert.equal(offered(answer(`${able} quiet`)), answer(`${able} quiet`), "never twice");
  assert.equal(offered("0000"), "0000");
});
