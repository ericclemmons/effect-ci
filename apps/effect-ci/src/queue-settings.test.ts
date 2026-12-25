// A push where main's ci.ts provides no merge queue, one for more branches, or a changed one: real Git pushes to the host's endpoint and queue.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import type { MergeQueueSettings } from "@effect-ci/ci/internal";
import { queueOf } from "../../../packages/ci/src/merge-queue.ts";
import { git, setup } from "./git-host.test-support.ts";

type Host = Awaited<ReturnType<typeof setup>>;
/** main's `ci.ts` provides the queues that file.txt says, as JSON after `#`. One with `protect` is a `CI.protect`. */
const host = async (checks?: NonNullable<Parameters<typeof setup>[0]>["checks"]): Promise<Host> => {
  const queues = (commit = ""): ReadonlyArray<MergeQueueSettings & { readonly protect?: ReadonlyArray<string> }> => JSON.parse(/#(.*)/.exec(s.storageGit("show", `${commit}:file.txt`))?.[1] ?? "[]");
  const s: Host = await setup({ ...(checks ? { checks } : {}), settings: async (_repo, branch, { pushed }) => queueOf(queues(s.storageHead("main") || pushed).filter(({ protect }) => !protect), branch, "main"),
    protects: async () => s.storageHead("main") ? queues(s.storageHead("main")).flatMap(({ branches, protect }) => [...branches ?? [], ...protect ?? []]) : [] });
  return s;
};
const says = (queues: ReadonlyArray<MergeQueueSettings | { readonly protect: ReadonlyArray<string> }>, more = "") => `${more}#${JSON.stringify(queues)}`;
const branch = (s: Host, name: string, from: string, text = name) => {
  git(s.work, "switch", "-qc", name, from);
  writeFileSync(join(s.work, `${name}.txt`), text);
  git(s.work, "add", "."); git(s.work, "commit", "--quiet", "-m", name);
};

test("no queue: a commit whose checks fail lands, its run comes after it, and the push says main is red", async () => {
  const s = await host();
  try {
    s.commit("nothing said");
    assert.equal((await s.push("main")).status, 0);
    const red = s.commit("broken"), pushed = await s.push("main");
    assert.equal(pushed.status, 0, pushed.output);
    assert.equal(s.storageHead("main"), red);
    assert.ok(!s.started.some(id => id.startsWith("artifacts-queue-")), "no run came before it landed");
    assert.match(pushed.output, new RegExp(`main stays at ${red.slice(0, 7)}`));
  } finally { await s.close(); }
});

test("no queue: two pushes made on the same commit both land, the second rebased, and nobody rewrites or deletes main", async () => {
  const s = await host();
  try {
    const base = s.commit("nothing said");
    await s.push("main");
    branch(s, "one", base); branch(s, "two", base);
    const pushed = await Promise.all(["one", "two"].map(name => s.push(`${name}:main`)));
    assert.deepEqual(pushed.map(({ status }) => status), [0, 0], pushed.map(({ output }) => output).join("\n"));
    assert.deepEqual(s.storageGit("log", "--format=%s", "main").split("\n").sort(), ["nothing said", "one", "two"]);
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

for (const [named, given, behind] of [["atOnce: 1", { atOnce: 1 }, "waits, and lands without it"], ["afterFailure: \"stop\"", { afterFailure: "stop" }, "is checked beside it, and refused with it"]] as const)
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
      if ("atOnce" in given) await new Promise(resolve => setTimeout(resolve, 1500)); else await until(() => checking.includes("green"));
      assert.deepEqual(checking, "atOnce" in given ? ["red"] : ["red", "green"]);
      end();
      assert.notEqual((await red).status, 0);
      const { status, output } = await green;
      if ("atOnce" in given) assert.equal(status, 0, output);
      else assert.match(output, /ahead did not pass, and this queue stops then; push again/);
      assert.equal(s.storageGit("log", "-1", "--format=%s", "main"), "atOnce" in given ? "green" : git(s.work, "log", "-1", "--format=%s", base));
    } finally { end(); await s.close(); }
  });
