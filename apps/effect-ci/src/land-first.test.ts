// A project whose ci.ts lands first (`CI.landFirst`): real Git pushes to the host's endpoint and queue.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { landedRunId, type RunIndex } from "./artifacts-push.ts";
import { mainFailedRunId, tellMainFailed } from "./event-ingest.ts";
import { git, setup } from "./git-host.test-support.ts";

/** main's `ci.ts` lands first where file.txt says so. */
const host = async () => {
  const s: Awaited<ReturnType<typeof setup>> = await setup({ landing: async (_repo, commit) => s.storageGit("show", `${commit}:file.txt`).includes("lands first") ? "first" : "queue" });
  return s;
};

test("a commit whose checks fail lands, its run comes after it, and the push says main is red", async () => {
  const s = await host();
  try {
    s.commit("lands first");
    assert.equal((await s.push("main")).status, 0);
    const red = s.commit("broken, lands first"), pushed = await s.push("main");
    assert.equal(pushed.status, 0, pushed.output);
    assert.equal(s.storageHead("main"), red);
    assert.ok(!s.started.some(id => id.startsWith("artifacts-queue-")), "no run came before it landed");
    assert.match(pushed.output, new RegExp(`main stays at ${red.slice(0, 7)}`));
  } finally { await s.close(); }
});

test("a push can't free itself from the checks: the ci.ts main is at decides", async () => {
  const s = await host();
  try {
    const green = s.commit("checks first");
    await s.push("main");
    s.commit("broken, lands first");
    const refused = await s.push("main");
    assert.notEqual(refused.status, 0);
    assert.equal(s.storageHead("main"), green);
  } finally { await s.close(); }
});

test("two pushes made on the same commit both land, the second rebased onto the first", async () => {
  const s = await host();
  try {
    const base = s.commit("lands first");
    await s.push("main");
    for (const name of ["one", "two"]) {
      git(s.work, "switch", "-qc", name, base);
      writeFileSync(join(s.work, `${name}.txt`), name);
      git(s.work, "add", "."); git(s.work, "commit", "--quiet", "-m", name);
    }
    const pushed = await Promise.all(["one", "two"].map(name => s.push(`${name}:main`)));
    assert.deepEqual(pushed.map(({ status }) => status), [0, 0], pushed.map(({ output }) => output).join("\n"));
    assert.deepEqual(s.storageGit("log", "--format=%s", "main").split("\n").sort(), ["lands first", "one", "two"]);
  } finally { await s.close(); }
});

test("the newest red commit on main starts MainFailed once, with what broke and how many were red before it", async () => {
  const commits = ["3", "2", "1"].map(n => n.repeat(40)), [newest, before, green] = commits as [string, string, string], created: Array<{ id: string; params: any }> = [];
  const states = new Map([[landedRunId("app", "main", before), "errored"], [landedRunId("app", "main", green), "complete"]]);
  const workflow = {
    create: async (made: { id: string; params: unknown }) => { if (created.some(({ id }) => id === made.id)) throw Error("exists"); created.push(made); },
    get: async (id: string) => { if (!states.has(id) && !created.some(made => made.id === id)) throw Error("not found"); return { status: async () => ({ status: states.get(id) }) }; },
  } as never;
  const index = { runFor: async () => undefined, setRunFor: async () => {}, landings: async () => commits } satisfies RunIndex;
  const tell = (revision: string, tags = ["Push", "MainFailed"]) => tellMainFailed({} as never, workflow, index, async () => ({ on: { default: tags } }), {
    repo: "app", branch: "main", repository: "https://example.invalid/app.git", revision, run: landedRunId("app", "main", revision),
    failed: [{ check: "test", result: "failed", failure: { target: "test", lines: ["> npm test", "Error: expected 2"] } }] });
  assert.equal((await tell(newest, ["Push"])).status, "ignored");
  assert.equal((await tell(before)).status, "ignored", "something landed since: that commit's run says how main is");
  assert.equal((await tell(newest)).status, "started");
  assert.equal((await tell(newest)).status, "started");
  assert.equal(created.length, 1);
  const run = landedRunId("app", "main", newest);
  assert.equal(created[0]!.id, mainFailedRunId("app", run));
  assert.deepEqual(created[0]!.params, { trigger: "remote", repository: "https://example.invalid/app.git", revision: newest,
    event: { type: "main_failed", payload: { commit: newest, run, failed: [{ check: "test", error: "Error: expected 2" }], inARow: 2 } } });
});
