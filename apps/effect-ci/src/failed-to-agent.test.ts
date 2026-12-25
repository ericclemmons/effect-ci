// `checks.pipe(Effect.tapError(() => askAgent))` on a host, where each check has a Container of its own.
import * as CI from "@effect-ci/ci";
import * as CIInternal from "@effect-ci/ci/internal";
import * as Effect from "effect/Effect";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import test from "node:test";
import { planProgram } from "./plan-runtime.ts";
import { run } from "./standalone-run.test-support.ts";

const lint = CI.step("lint", function* () {}), unit = CI.step("unit", function* () {}), deploy = CI.step("deploy", function* () {});
const askAgent = CI.step("ask agent", function* () { yield* CI.env("EFFECT_CI_FAILURE"); yield* CI.env("AGENT_TOKEN"); });
const workflow = CI.on({ Push: function* () { yield* CI.all([lint, unit]).pipe(Effect.tapError(() => askAgent)); yield* deploy; } });
const revision = "a".repeat(40), push = { name: "push", ref: "refs/heads/main" };

/** A run where `red` fail: each command that ran, by step, and whether the run failed. */
const pushed = async (red: ReadonlyArray<string>) => {
  const plan = async (failed: ReadonlyArray<string>) => JSON.stringify(await planProgram({ default: workflow }, [], tmpdir(), push, failed.map(id => ({ id, own: true }))));
  const plans = new Map(await Promise.all([[], ["lint"], ["unit"], ["lint", "unit"], ["unit", "lint"]].map(async failed => [failed.join(", "), await plan(failed)] as const)));
  const ran = new Map<string, string>();
  const { failure } = await run({ trigger: "remote", repository: "https://example.com/app.git", ref: push.ref, revision }, { environment: { EFFECT_CI_PUBLIC_URL: "https://ci.example.com/" },
    plan: name => plans.get(/plan after (.*)$/.exec(name)?.[1] ?? "")!,
    onLaunch: async ({ stepId, command }) => {
      ran.set(stepId, command);
      return stepId.startsWith("plan after") || !red.includes(stepId) ? undefined : { exitCode: CIInternal.checkExit.own, stdout: "", stderr: `Error: ${stepId} broke` };
    } });
  return { ran, failure };
};

test("the agent is asked once every check ended, with each failure's text and the run's page, and nothing after it runs", async () => {
  const { ran, failure } = await pushed(["lint", "unit"]);
  assert.ok(failure, "the run stays red");
  const asked = JSON.parse(/EFFECT_CI_FAILURE='(.*?)' \$r run/s.exec(ran.get("ask agent") ?? "")?.[1] ?? "{}");
  assert.equal(asked.run, "https://ci.example.com/runs/run-1");
  assert.deepEqual(asked.checks.map(({ check, error }: { check: string; error: string }) => [check, error]).sort(), [["lint", "Error: lint broke"], ["unit", "Error: unit broke"]]);
  assert.ok(!ran.has("deploy"));
  assert.ok(!ran.get("lint")!.includes("EFFECT_CI_FAILURE"), "only the step that asks for it");
});

test("nothing failed: nobody asks the agent", async () => {
  const { ran, failure } = await pushed([]);
  assert.equal(failure, undefined);
  assert.deepEqual([...ran.keys()].filter(id => id === "ask agent" || id === "deploy"), ["deploy"]);
});

test("a check that hands its failure on isn't optional: neither the first that fails, nor the second", async () => {
  const checks = async (workflow: unknown, failed: ReadonlyArray<string> = []) => ((await planProgram({ default: workflow }, [], tmpdir(), push, failed.map(id => ({ id, own: true })))).plan as any).plan.next.checks
    .filter(({ recovers, fails }: { recovers?: string; fails?: true }) => recovers && !fails).map(({ id }: { id: string }) => id);
  assert.deepEqual(await checks(workflow), []);
  assert.deepEqual(await checks(workflow, ["lint"]), []);
  assert.deepEqual(await checks(CI.on({ Push: function* () { yield* CI.optional(lint); yield* unit; } })), ["lint"]);
});
