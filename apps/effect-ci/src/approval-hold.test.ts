// An approval is asked at once, and its Container is kept a while for a quick answer.
import assert from "node:assert/strict";
import test from "node:test";
import * as CIInternal from "@effect-ci/ci/internal";
import { run, type Platform } from "./standalone-run.test-support.ts";

/** One run whose check asks before it ships: what its Container was asked to do, and each question's name. */
const asks = async (answers: ReadonlyArray<"approved" | "rejected" | "nobody">, { lost = (): boolean => false, undo = false, questions = ["Ship?"], more = {} as Partial<Platform> } = {}) => {
  const did: string[] = [], asked: string[] = [], waits = [...answers];
  let asker: string | undefined;
  const marker = (stepId: string, title: string, key: string) => `${CIInternal.approvalRequestMarker}${JSON.stringify({ stepId, title, summary: "", key })}\n${undo ? `${CIInternal.approvalUndoMarker}${JSON.stringify(["release"])}\n` : ""}`;
  const { failure } = await run({}, { ...more, lost: () => { did.push("still there?"); return lost(); },
    onApproval: name => { asked.push(name.replace(/^approval:/, "")); did.push("ask"); const answer = waits.shift(); if (!answer || answer === "nobody") throw Error("Timed out"); return answer; },
    onContainer: (name, method) => { if (!asker || name.includes(asker)) if (["checkpoint", "restore", "interrupt"].includes(method) && did.length) did.push(method === "interrupt" ? "stop" : method); },
    onLaunch: async ({ stepId, command }) => {
      if (!command.includes("$r run") || (asker ??= stepId) !== stepId) return;
      const yes = [...command.matchAll(new RegExp(`${CIInternal.approvedRequestPrefix}\\w*=([0-9a-f]+)`, "g"))].map(([, key]) => key);
      const next = questions.find((_, index) => !yes.includes(`${index}`.repeat(16)));
      did.push(next && !command.includes(CIInternal.undoVariable) ? "run" : command.includes(CIInternal.undoVariable) ? "undo" : "ship");
      return next ? { exitCode: 4, stdout: "", stderr: marker(`${stepId}-${questions.indexOf(next)}`, next, `${questions.indexOf(next)}`.repeat(16)) } : { exitCode: 0, stdout: "", stderr: "" };
    } });
  return { did: did.join(", "), asked, passed: failure === undefined, failure: String(failure) };
};

test("a quick yes goes on in the Container that asked: nothing is saved or restored", async () => {
  const { did, passed, failure } = await asks(["approved"]);
  assert.ok(passed, failure);
  assert.equal(did, "run, ask, still there?, ship");
});

test("without a quick answer it is saved, and a later yes goes on from there", async () => {
  const { did, asked, passed, failure } = await asks(["nobody", "approved"]);
  assert.ok(passed, failure);
  assert.equal(did, "run, ask, still there?, checkpoint, stop, ask, restore, ship");
  assert.equal(asked[1], `${asked[0]} (wait 2)`, "the same question");
});

test("a quick no ends it, and nobody ever ends it", async () => {
  const no = await asks(["rejected"]);
  assert.ok(!no.passed);
  assert.equal(no.did, "run, ask");
  assert.ok(!(await asks(["nobody", "nobody"])).passed);
});

for (const [when, answers] of [["a yes", ["approved", "approved"]], ["the wait", ["nobody", "approved"]]] as const) test(`a Container lost before ${when} came back: the step starts over and asks another question`, async () => {
  let times = 0;
  const { did, asked, passed, failure } = await asks(answers, { lost: () => ++times === 1 });
  assert.ok(passed, failure);
  assert.equal(did, "run, ask, still there?, run, ask, still there?, ship");
  assert.notEqual(asked[0], asked[1]);
  assert.doesNotMatch(asked[1]!, /wait/, "not a later wait of the first one: its answer counts for nothing");
});

test("a Container lost again and again ends the step: it never ships", async () => {
  const { did, passed } = await asks(["approved", "approved", "approved", "approved"], { lost: () => true });
  assert.ok(!passed);
  assert.equal(did, "run, ask, still there?, run, ask, still there?, run, ask, still there?");
});

test("a step that would undo something, and its second question, are saved before they ask", async () => {
  const undone = await asks(["rejected"], { undo: true });
  assert.equal(undone.did, "run, checkpoint, stop, ask, restore, undo");
  const { did, passed, failure } = await asks(["approved", "approved"], { questions: ["Ship?", "Announce?"] });
  assert.ok(passed, failure);
  assert.equal(did, "run, ask, still there?, run, checkpoint, stop, ask, restore, ship");
});

test("the check ends while its save is deleted, and the run after that", async t => {
  const order: string[] = [], real = globalThis.fetch;
  let end = () => {};
  const ended = new Promise<void>(resolve => { end = resolve; });
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    assert.ok(init?.method === "DELETE" && /\/containers\/snapshots\/[0-9a-f-]{36}$/.test(url), url);
    // A check that waits for this would never end.
    await Promise.race([ended, new Promise(resolve => setTimeout(resolve, 2_000))]);
    order.push("save deleted");
    return new Response(null, { status: 200 });
  }) as typeof fetch;
  t.after(() => { globalThis.fetch = real; });
  const { passed, failure } = await asks(["nobody", "approved"], { more: { environment: { EFFECT_CI_DEPLOY_ACCOUNT_ID: "0".repeat(32), CLOUDFLARE_CONTAINERS_TOKEN: "containers" },
    onStep: name => { if (/(?:^|:)check:"/.test(name) && order.push(name) === 2) end(); } } });
  order.push("run ended");
  assert.ok(passed, failure);
  assert.deepEqual(order, ['check:"check-b"', 'check:"check-a"', "save deleted", "run ended"]);
});
