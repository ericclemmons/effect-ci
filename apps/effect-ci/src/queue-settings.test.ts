// A push where main's ci.ts provides no merge queue, one for more branches, or a changed one: real Git pushes to the host's endpoint and queue.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { MergeQueueSettings } from "@effect-ci/ci/internal";
import { queueOf } from "../../../packages/ci/src/merge-queue.ts";
import { dispatchArtifactsPush, landedRunId, landPendingMerge, pushedRuns, type PendingMerge, type RunIndex } from "./artifacts-push.ts";
import type { QueuesRead } from "./host-object.ts";
import { landingSettings } from "./landing-settings.ts";
import type { WorkflowManifest } from "./plan-manifest.ts";
import { git, setup } from "./git-host.test-support.ts";
import { whatAPushMayDo } from "../domain/landing/protected.ts";

type Host = Awaited<ReturnType<typeof setup>>;
/** main's `ci.ts` provides the queues that file.txt says, as JSON after `#`. One with `protect` is a `CI.protect`. Without `#` it can't be read. */
const host = async (checks?: NonNullable<Parameters<typeof setup>[0]>["checks"], index?: RunIndex): Promise<Host> => {
  let read: QueuesRead | undefined;
  const provides = (commit: string): ReadonlyArray<MergeQueueSettings & { readonly protect?: ReadonlyArray<string> }> | undefined => {
    const text = s.storageGit("show", `${commit}:file.txt`), said = /#(.*)/.exec(text)?.[1];
    if (text === "storage fails") throw new Error("storage didn't answer");
    return said === undefined ? undefined : JSON.parse(said);
  };
  const settings = (pushed?: string) => landingSettings({ kept: async () => read ? { read } : {}, keep: async kept => { read = kept; }, head: async () => s.storageHead("main"), plan: async commit => {
    const layers = provides(commit);
    return !layers ? { refused: "vite.config.ts says which tasks exist" } : { queues: layers.filter(({ protect }) => !protect), protects: layers.flatMap(({ branches, protect }) => [...branches ?? [], ...protect ?? []]), on: {} } as unknown as WorkflowManifest;
  } }, pushed);
  const s: Host = await setup({ ...(checks ? { checks } : {}), ...(index ? { index } : {}), settings: async (_repo, branch, { pushed }) => queueOf((await settings(pushed)).queues, branch, "main"), protects: () => settings() });
  return s;
};
const says = (queues: ReadonlyArray<MergeQueueSettings | { readonly protect: ReadonlyArray<string> }>, more = "") => `${more}#${JSON.stringify(queues)}`;
const branch = (s: Host, name: string, from: string, text = name) => {
  git(s.work, "switch", "-qc", name, from);
  writeFileSync(join(s.work, `${name}.txt`), text);
  git(s.work, "add", "."); git(s.work, "commit", "--quiet", "-m", name);
};

// ../domain/landing/protected.ts says what comes of each push.
const given: Readonly<Record<string, ReadonlyArray<MergeQueueSettings | { readonly protect: ReadonlyArray<string> }>>> = {
  "main": [], "main, with a queue": [{}], "staging, in CI.protect": [{ protect: ["staging"] }], "staging, with a queue": [{ branches: ["staging"] }], "any other branch": [{ protect: ["staging"] }] };
for (const [which, may] of Object.entries(whatAPushMayDo)) test(`a push to ${which} that deletes it, force-pushes it, or fails its checks`, async () => {
  const s = await host(), to = /^(main|staging)/.exec(which)?.[0] ?? "feature";
  try {
    const base = s.commit(says(given[which]!));
    await s.push("main"); if (to !== "main") await s.push(`main:${to}`);
    const came = async (spec: string) => { const before = s.storageHead(to), { output } = await s.push(spec); return s.storageHead(to) === before ? "refused" : output.includes(`✓ ${to} → `) ? "lands" : "taken"; };
    branch(s, "red", base, "broken");
    const fails = await came(`red:${to}`);
    git(s.work, "switch", "-q", "--orphan", "off"); writeFileSync(join(s.work, "file.txt"), says([])); git(s.work, "add", "."); git(s.work, "commit", "--quiet", "-m", "off");
    const forced = await came(`+off:${to}`);
    assert.deepEqual([await came(`:${to}`), forced, fails], may);
  } finally { await s.close(); }
});

test("no queue: a commit whose checks fail lands, its run comes after it, and the push says main is red", async () => {
  const s = await host();
  try {
    s.commit(says([]));
    assert.equal((await s.push("main")).status, 0);
    const red = s.commit(says([], "broken")), pushed = await s.push("main");
    assert.equal(pushed.status, 0, pushed.output);
    assert.equal(s.storageHead("main"), red);
    assert.ok(!s.started.some(id => id.startsWith("artifacts-queue-")), "no run came before it landed");
    assert.match(pushed.output, new RegExp(`main stays at ${red.slice(0, 7)}`));
  } finally { await s.close(); }
});

test("no queue: two pushes made on the same commit both land, the second rebased, and nobody rewrites or deletes main", async () => {
  const s = await host();
  try {
    const base = s.commit(says([]));
    await s.push("main");
    branch(s, "one", base); branch(s, "two", base);
    const pushed = await Promise.all(["one", "two"].map(name => s.push(`${name}:main`)));
    assert.deepEqual(pushed.map(({ status }) => status), [0, 0], pushed.map(({ output }) => output).join("\n"));
    assert.deepEqual(s.storageGit("log", "--format=%s", "main").split("\n").sort(), [says([]), "one", "two"]);
    const at = s.storageHead("main");
    assert.notEqual((await s.push(":main")).status, 0);
    git(s.work, "switch", "-q", "--orphan", "other"); writeFileSync(join(s.work, "x"), "x"); git(s.work, "add", "."); git(s.work, "commit", "--quiet", "-m", "other");
    assert.notEqual((await s.push("+other:main")).status, 0);
    assert.equal(s.storageHead("main"), at);
  } finally { await s.close(); }
});

test("a push can't turn main's queue off for itself: the ci.ts main is at decides", async () => {
  const s = await host();
  try {
    const green = s.commit(says([{}]));
    await s.push("main");
    s.commit(says([], "broken"));
    const refused = await s.push("main");
    assert.notEqual(refused.status, 0);
    assert.equal(s.storageHead("main"), green);
  } finally { await s.close(); }
});

test("a queue for main and staging: red stays off both, and any other branch moves at once", async () => {
  const s = await host();
  try {
    const base = s.commit(says([{ branches: ["main", "staging"] }]));
    await s.push("main");
    assert.equal((await s.push("main:staging")).status, 0);
    assert.equal(s.storageHead("staging"), base);
    branch(s, "red", base, "broken");
    const refused = await s.push("red:staging");
    assert.notEqual(refused.status, 0);
    assert.equal(s.storageHead("staging"), base);
    assert.notEqual((await s.push(":staging")).status, 0, "nobody deletes it");
    await s.push("red");
    assert.notEqual(s.storageHead("red"), "");
    branch(s, "green", base);
    assert.equal((await s.push("green:staging")).status, 0);
    assert.equal(s.storageHead("main"), base);
    assert.equal(s.storageGit("log", "-1", "--format=%s", "staging"), "green");
  } finally { await s.close(); }
});

test("staging protected without a queue: red lands, pushes at the same time are rebased, a conflict, a force-push and a delete are refused, and a push can't take it away", async () => {
  const s = await host();
  try {
    const base = s.commit(says([{ protect: ["staging"] }]));
    await s.push("main");
    await s.push("main:staging");
    branch(s, "red", base, "broken");
    assert.equal((await s.push("red:staging")).status, 0);
    assert.equal(s.storageHead("staging"), git(s.work, "rev-parse", "red"));
    assert.ok(!s.started.some(id => id.startsWith("artifacts-queue-")), "no run came before one landed");
    const at = s.storageHead("staging")!;
    // Made on the same commit, at once: Git itself asks for a fetch once staging has moved.
    const both = (one: string, two: string) => Promise.all([one, two].map(name => s.push(`${name}:staging`)));
    branch(s, "one", at); branch(s, "two", at);
    assert.deepEqual((await both("one", "two")).map(({ status }) => status), [0, 0]);
    assert.deepEqual(s.storageGit("log", "-2", "--format=%s", "staging").split("\n").sort(), ["one", "two"]);
    const moved = s.storageHead("staging");
    await s.run(s.work, ["fetch", "--quiet", s.remote, "staging"]);
    for (const name of ["left", "right"]) { git(s.work, "switch", "-qc", name, "FETCH_HEAD"); writeFileSync(join(s.work, "same.txt"), name); git(s.work, "add", "."); git(s.work, "commit", "--quiet", "-m", name); }
    const conflicting = await both("left", "right");
    assert.deepEqual(conflicting.map(({ status }) => status === 0).sort(), [false, true]);
    assert.match(conflicting.find(({ status }) => status !== 0)!.output, /conflicts with staging \(\w{7}\) in same\.txt/);
    const last = s.storageHead("staging");
    assert.equal(s.storageGit("rev-parse", "staging^"), moved);
    git(s.work, "switch", "-q", "--orphan", "off"); writeFileSync(join(s.work, "file.txt"), says([])); git(s.work, "add", "."); git(s.work, "commit", "--quiet", "-m", "off");
    assert.notEqual((await s.push("+off:staging")).status, 0);
    assert.match((await s.push(":staging")).output, /staging is protected: it cannot be deleted/);
    assert.equal(s.storageHead("staging"), last);
    await s.push("red");
    assert.equal((await s.push(":red")).status, 0, "any other branch can go");
  } finally { await s.close(); }
});

test("a commit that staging's queue passed is checked again for main, and refused there when main's checks fail", async () => {
  const s = await host(async ({ params, storage }) => params.queue?.base === "staging" || !git(storage, "show", `${params.revision}:red.txt`).includes("unfit"));
  try {
    writeFileSync(join(s.work, "red.txt"), "fit");
    const base = s.commit(says([{ branches: ["main", "staging"] }]));
    await s.push("main"); await s.push("main:staging");
    git(s.work, "switch", "-qc", "red", base); writeFileSync(join(s.work, "red.txt"), "unfit"); git(s.work, "add", "."); git(s.work, "commit", "--quiet", "-m", "red");
    const red = git(s.work, "rev-parse", "red");
    assert.equal((await s.push("red:staging")).status, 0);
    assert.equal(s.storageHead("staging"), red);
    const refused = await s.push("red:main");
    assert.notEqual(refused.status, 0, refused.output);
    assert.equal(s.storageHead("main"), base);
    assert.equal(s.started.filter(id => id.startsWith("artifacts-queue-app-") && id.includes(red.slice(0, 13))).length, 2, "one run for each branch it is to land on");
  } finally { await s.close(); }
});

for (const [how, text] of [["the plan sandbox refuses it", "unreadable"], ["storage fails", "storage fails"]] as const) test(`main's ci.ts can't be read any more, as ${how}: staging keeps the protection that was read last, and says nothing about it`, async () => {
  const s = await host();
  try {
    const base = s.commit(says([{ branches: ["staging"] }]));
    await s.push("main"); await s.push("main:staging");
    s.commit(text);
    await s.push("main");
    assert.notEqual(s.storageHead("main"), base);
    branch(s, "red", base, "broken");
    const refused = await s.push("red:staging");
    assert.notEqual(refused.status, 0, refused.output);
    assert.equal(s.storageHead("staging"), base);
    const deleted = await s.push(":staging");
    assert.match(deleted.output, /staging is protected: it cannot be deleted/);
    assert.doesNotMatch(deleted.output, /couldn't be read/);
  } finally { await s.close(); }
});

test("main's ci.ts could never be read: a push to another branch says that no protection in it holds", async () => {
  const s = await host();
  try {
    s.commit("unreadable");
    await s.push("main");
    const pushed = await s.push("main:staging");
    assert.equal(pushed.status, 0);
    assert.match(pushed.output, /main's ci\.ts couldn't be read here, so any CI\.protect or CI\.mergeQueue in it for another branch doesn't hold: vite\.config\.ts says which tasks exist/);
  } finally { await s.close(); }
});

/** What the host keeps (host-object.ts), in memory. */
const memoryIndex = () => {
  const values = new Map<string, unknown>(), key = (...parts: ReadonlyArray<string>) => JSON.stringify(parts);
  return {
    runFor: async (repo, commit) => values.get(key("run", repo, commit)) as string | undefined,
    setRunFor: async (repo, commit, id) => { values.set(key("run", repo, commit), id); },
    recordHostMove: async (...move) => { values.set(key("move", ...move), true); },
    forgetHostMove: async (...move) => { values.delete(key("move", ...move)); },
    takeHostMove: async (...move) => values.delete(key("move", ...move)),
    setPendingMerge: async (repo, revision, merge) => { values.set(key("pending", repo, revision), merge); },
    pendingMerge: async (repo, revision) => values.get(key("pending", repo, revision)) as PendingMerge | undefined,
    takePendingMerge: async (repo, revision) => { const at = key("pending", repo, revision), merge = values.get(at) as PendingMerge | undefined; values.delete(at); return merge; },
    landed: async (...commit) => values.get(key("landed", ...commit)) === true,
    setLanded: async (repo, name, commit) => { values.set(key("landed", repo, name, commit), true); },
  } satisfies RunIndex;
};
/** Storage's push event for a branch, as Artifacts sends one for every move, the host's own too. */
const eventsOf = (t: TestContext, s: Host, index: RunIndex) => {
  // The dispatch takes only Artifacts' own URLs: the same storage, by the name it has live.
  const live = `https://${"0".repeat(32)}.artifacts.cloudflare.net/git/acme-ci/`, local = s.repository.replace(/app\.git$/, ""), send = globalThis.fetch;
  t.mock.method(globalThis, "fetch", (url: string, init: RequestInit) => send(typeof url === "string" ? url.replace(live, local) : url, init));
  const environment = { ...s.environment, ARTIFACTS: { get: async (repo: string) => ({ ...await s.environment.ARTIFACTS.get(repo), info: async () => ({ remote: `${live}${repo}.git`, defaultBranch: "main" }) }) } as unknown as Artifacts };
  return { environment, event: (name: string, before: string, after: string) => dispatchArtifactsPush({ type: "cf.artifacts.repo.pushed", source: { namespace: "acme-ci", repoName: "app" }, payload: { ref: `refs/heads/${name}`, before, after } }, environment, s.workflow, index) };
};

for (const [named, given] of [["a queue", { branches: ["main", "staging"] }], ["CI.protect", { protect: ["staging"] }]] as const)
  test(`staging with ${named}: a commit that lands there runs once as staging, and the event of the host's own move starts nothing`, async t => {
    const index = memoryIndex(), s = await host(undefined, index);
    try {
      const { event } = eventsOf(t, s, index), base = s.commit(says([given]));
      await s.push("main"); await s.push("main:staging");
      await event("staging", "0".repeat(40), base);
      branch(s, "green", base);
      const green = git(s.work, "rev-parse", "green"), before = s.started.length;
      assert.equal((await s.push("green:staging")).status, 0);
      assert.deepEqual(await event("staging", base, green), { skipped: "the host's own move" });
      assert.deepEqual(s.started.slice(before).filter(id => !id.startsWith("artifacts-queue-")), [landedRunId("app", "staging", green)]);
      const known = await pushedRuns(index, "app", green);
      assert.ok(known?.branch === "staging" && known.runs.includes(landedRunId("app", "staging", green)), "main's checks may ask for what passed in it");
    } finally { await s.close(); }
  });

test("a commit pushed to storage's main lands by main's queue run, never by staging's of the same commit", async t => {
  const index = memoryIndex(), s = await host(async ({ params, storage }) => params.queue?.base !== "main" || git(storage, "log", "-1", "--format=%s", params.revision) !== "raw" || await new Promise<boolean>(() => {}), index);
  try {
    const { environment, event } = eventsOf(t, s, index), storage = join(s.dir, "storage", "app.git");
    const base = s.commit(says([{ branches: ["main", "staging"] }]));
    await s.push("main");
    branch(s, "raw", base);
    const raw = git(s.work, "rev-parse", "raw");
    git(s.work, "push", "--quiet", storage, "raw:main");
    await event("main", base, raw);
    assert.equal(s.storageHead("main"), base, "taken back");
    assert.equal(await landPendingMerge(environment, index, "app", raw, s.workflow, { queue: { base: "staging" } }), null);
    assert.equal(s.storageHead("main"), base);
    assert.equal((await landPendingMerge(environment, index, "app", raw, s.workflow, { queue: { base: "main" } }))?.moved, "ok");
    assert.equal(s.storageHead("main"), raw);
  } finally { await s.close(); }
});

for (const [named, given, behind] of [["concurrency: 1", { concurrency: 1 }, "waits, and lands without it"], ["afterFailure: \"stop\"", { afterFailure: "stop" }, "is checked beside it, and refused with it"]] as const)
  test(`${named}: the push behind a failing one ${behind}`, async () => {
    let end = () => {};
    const failing = new Promise<void>(resolve => { end = resolve; }), checking: string[] = [];
    const s = await host(async ({ params, storage }) => {
      const subject = git(storage, "log", "-1", "--format=%s", params.revision);
      if (params.queue) checking.push(subject);
      if (subject === "red") await failing;
      return subject !== "red";
    });
    const until = async (what: () => boolean) => { while (!what()) await new Promise(resolve => setTimeout(resolve, 20)); };
    try {
      const base = s.commit(says([given]));
      await s.push("main");
      checking.length = 0;
      branch(s, "red", base); branch(s, "green", base);
      const red = s.push("red:main");
      await until(() => checking.includes("red"));
      const green = s.push("green:main");
      if ("concurrency" in given) await new Promise(resolve => setTimeout(resolve, 1500)); else await until(() => checking.includes("green"));
      assert.deepEqual(checking, "concurrency" in given ? ["red"] : ["red", "green"]);
      end();
      assert.notEqual((await red).status, 0);
      const { status, output } = await green;
      if ("concurrency" in given) assert.equal(status, 0, output);
      else assert.match(output, /ahead did not pass, and this queue stops then; push again/);
      assert.equal(s.storageGit("log", "-1", "--format=%s", "main"), "concurrency" in given ? "green" : git(s.work, "log", "-1", "--format=%s", base));
    } finally { end(); await s.close(); }
  });
