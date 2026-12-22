import assert from "node:assert/strict";
import test from "node:test";
import * as CI from "./index.ts";
import { ChecksAsked, PlanLimit, StepsNeeded } from "./internal.ts"
import * as Effect from "effect/Effect";

test("thrown and typed failures mark their origin failed and blocked dependents skipped", async () => {
  for (const typed of [false, true]) {
    const original = Error(typed ? "typed failure" : "thrown failure");
    let attempt: CI.WorkflowAttempt | undefined, builds = 0;
    const events: CI.RuntimeEvent[] = [];
    const prepare = CI.step<string>("prepare", function* () { return "prepared"; });
    const check = CI.step("test", function* () {
      yield* prepare;
      if (typed) return yield* Effect.fail(original);
      throw original;
    });
    const build = CI.step<string>("build", function* () {
      yield* check;
      builds++; return "built";
    });
    await assert.rejects(CI.runPromise(CI.workflow("failure-status", () => build), {
      output: "silent", onAttempt: value => { attempt = value; }, onEvent: event => { events.push(event); },
    }), typed ? /typed failure/ : /thrown failure/);
    assert.ok(attempt);
    assert.equal(attempt.conclusion, "failure");
    assert.equal(attempt.plan.nodes.find(n => n.id === "test")!.status, "failed");
    assert.equal(attempt.plan.nodes.find(n => n.id === "build")!.status, "skipped");
    assert.equal(attempt.outputs.prepare, "prepared");
    assert.equal(Object.hasOwn(attempt.outputs, "test"), false);
    assert.equal(Object.hasOwn(attempt.outputs, "build"), false);
    assert.equal(builds, 0);
    assert.deepEqual(events.flatMap(e => e.type === "step.status" && e.status === "failed" ? [e.stepId] : []), ["test"]);
  }
});

test("interrupted concurrent siblings are skipped, not falsely left queued or marked as failures", async () => {
  let attempt: CI.WorkflowAttempt | undefined, completed = false;
  const broken = CI.step<void>("broken", function* () { yield* Effect.sleep(10); throw Error("original failure"); });
  const sibling = CI.step<void>("sibling", function* () { yield* Effect.sleep(1000); completed = true; });
  await assert.rejects(CI.runPromise(CI.workflow("parallel-failure", function* () {
    yield* Effect.all([broken, sibling], { concurrency: "unbounded" });
  }), { output: "silent", onAttempt: value => { attempt = value; } }), /original failure/);
  assert.ok(attempt);
  assert.equal(attempt.plan.nodes.find(n => n.id === "broken")!.status, "failed");
  assert.equal(attempt.plan.nodes.find(n => n.id === "sibling")!.status, "skipped");
  assert.equal(completed, false);
});

// Before, two of them failing together, or one whose error the step wrapped, counted as its own failure: the workflow passed.
test("an optional step may fail; what it needs may not, one or several together", async () => {
  const fails = (id: string) => CI.step(id, function* () { yield* Effect.fail(new Error(`${id} broke`)) })
  const run = async (body: () => Generator<any, unknown, any>) => {
    const ended: Record<string, string> = {}
    const exit = await Effect.runPromiseExit(CI.run(CI.workflow("ci", function* () { yield* CI.optional(CI.step("report", body)) }), {
      output: "silent", onEvent: (event) => { if (event.type === "step.status") ended[event.stepId] = event.status },
    }))
    return [exit._tag, ended.report]
  }
  assert.deepEqual(await run(function* () { yield* Effect.fail(new Error("its own")) }), ["Success", "warning"])
  assert.deepEqual(await run(function* () { yield* fails("lint") }), ["Failure", "skipped"])
  assert.deepEqual(await run(function* () { yield* CI.all([fails("lint"), fails("types")]) }), ["Failure", "skipped"])
  assert.deepEqual(await run(function* () { yield* CI.all([CI.all([fails("lint"), fails("types")]), fails("docs")]) }), ["Failure", "skipped"])
  assert.deepEqual(await run(function* () { yield* fails("lint").pipe(Effect.mapError(() => new Error("no report"))) }), ["Failure", "skipped"])
  assert.deepEqual(await run(function* () { yield* CI.optional(fails("lint")); yield* Effect.fail(new Error("its own")) }), ["Success", "warning"])
  // One it needs crashed, also when the step goes on with an error of its own. A crash of its own isn't optional either.
  const crashes = CI.step("crash", function* () { throw new Error("crashed") })
  assert.deepEqual(await run(function* () { yield* crashes.pipe(Effect.catchDefect(() => Effect.fail(new Error("no report")))) }), ["Failure", "skipped"])
  assert.deepEqual(await run(function* () { throw new Error("crashed") }), ["Failure", "failed"])
  const together = CI.step("both", function* () { yield* CI.all([fails("lint"), fails("types")]) })
  assert.deepEqual(await run(function* () { yield* together }), ["Failure", "skipped"])
})

test("a needed step that fails ends the run, also when a finalizer waits for it; no other step starts", { timeout: 20_000 }, async () => {
  const fails = CI.step("lint", function* () { yield* Effect.fail(new Error("lint broke")) }), ran: Array<string> = []
  const cleanup = CI.step("cleanup", function* () { yield* Effect.sync(() => { ran.push("cleanup") }) })
  const run = async (body: Effect.Effect<any, any, any>) => {
    let needed = false
    const exit = await Effect.runPromiseExit(CI.run(CI.workflow("ci", CI.step("deploy", () => body)), { output: "silent" }).pipe(Effect.provideService(StepsNeeded, { ids: ["lint"], failed: () => { needed = true } })) as Effect.Effect<any>)
    return [exit._tag, needed, ran.join()]
  }
  const again = Effect.ignore(CI.optional(fails))
  for (const body of [CI.optional(fails).pipe(Effect.ensuring(again)), Effect.void.pipe(Effect.ensuring(again)), Effect.void.pipe(Effect.ensuring(Effect.ignore(CI.all([CI.optional(fails), Effect.sleep(5)])))),
    fails.pipe(Effect.ensuring(Effect.ignore(cleanup)))])
    assert.deepEqual(await run(body), ["Failure", true, ""])
})

test("on a host, a plan whose code never ends fails and says so", { timeout: 20_000 }, async () => {
  const test = CI.step("test", function* () {})
  for (const waits of [Effect.promise(() => new Promise<void>(() => {})), Effect.uninterruptible(Effect.never), Effect.void.pipe(Effect.ensuring(Effect.never))])
    await assert.rejects(Effect.runPromise(CI.run(CI.workflow("ci", function* () { yield* test; yield* waits }), { mode: "plan", output: "silent" }).pipe(
      Effect.provideService(ChecksAsked, []), Effect.provideService(PlanLimit, 200)) as Effect.Effect<any>), /didn't end in 0.2 s/)
})
