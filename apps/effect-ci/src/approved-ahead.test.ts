// A step whose earlier yes still counts starts no Container, when this commit's own plan surely asks what a run would.
// In every other case a Container starts, and the run asks. The host's records are `approvedResult`'s: scripts/examples.ts
// runs approval-split with those.
import assert from "node:assert/strict";
import test from "node:test";
import * as CI from "@effect-ci/ci";
import * as CIInternal from "@effect-ci/ci/internal";
import * as Effect from "effect/Effect";
import { MinimumLogLevel } from "effect/References";
import { planProgram } from "./plan-runtime.ts";
import { standaloneProgram } from "./standalone-program.ts";

const main = CIInternal.eventFromName("push", { provider: "cloudflare", ref: "refs/heads/main" });
type Body = () => Generator<any, unknown, any>;
interface Host { readonly kept?: true; readonly force?: true; /** The yes no longer counts: another secret, version or file, or the last answer was a no. */ readonly no?: true; /** Checks with an earlier pass that counts. */ readonly reused?: ReadonlyArray<string> }

/** Runs main's checks where the deploy was approved before: the checks that started a Container. */
const started = async (module: Readonly<Record<string, unknown>>, { kept, force, no, reused = [] }: Host = {}) => {
  const planned = async () => JSON.parse(JSON.stringify(await planProgram(module, [], "/workspace/repository", { name: "push", ref: "refs/heads/main" }))) as unknown;
  const containers = new Set<string>(), reads = { reads: [], dirs: [] };
  const program = standaloneProgram(".", [], undefined, undefined, force, undefined, undefined, {
    containers: 4, event: main,
    planInIsolate: async () => kept ? { refused: "it uses the network" } : { planned: await planned(), goals: [], ...reads },
    keptPlan: async () => ({ checks: [], first: [], asked: { stepId: "project workflow", command: "", cwd: "", secrets: [] }, text: JSON.stringify(await planned()) }) as never,
    reuse: async ({ stepId }) => reused.includes(stepId),
    approved: async () => !no,
  });
  await Effect.runPromiseExit(CI.run(program.workflow, { output: "silent", ci: true, event: main, source: { checkout: Effect.succeed(CI.Workspace.local("/workspace/repository")) },
    workspaceFileSystem: { readFile: () => Effect.undefined, exists: () => Effect.succeed(false) },
    executor: { execute: ({ stepId }: { readonly stepId: string }) => { containers.add(stepId); return Effect.succeed({ exitCode: 1, stdout: "", stderr: "" }); } } } as never).pipe(Effect.provideService(MinimumLogLevel, "None")));
  return [...containers].sort();
};

const asks = function* (title = "Ship it?"): Generator<any, void, any> { yield* CI.approval({ title }); yield* (yield* CI.workspace).exec("deploy"); };
const project = (body: Body, options: Parameters<typeof CI.step>[2] = {}) => {
  const deploy = CI.step("deploy", body, options);
  return { deploy, default: CI.workflow("ci", function* () { yield* deploy; }) };
};

test("the earlier yes counts: nothing starts", async () => assert.deepEqual(await started(project(() => asks())), []));

test("a variable it declares gives its code nothing, so nothing starts", async () => assert.deepEqual(await started(project(function* () {
  yield* CI.env("CLOUDFLARE_API_TOKEN");
  yield* CI.optional(CI.env("SENTRY_TOKEN"));
  yield* asks();
})), []));

const hosts: Readonly<Record<string, Host>> = { "a kept plan, whose text may hold another day": { kept: true }, "a run that is forced": { force: true }, "a yes that no longer counts": { no: true } };
for (const [what, host] of Object.entries(hosts)) test(`${what} asks`, async () => assert.deepEqual(await started(project(() => asks()), host), ["deploy"]));

const looked = CI.step("looked", function* () { return yield* (yield* CI.workspace).exists("made-by-a-run"); });
const bodies: Readonly<Record<string, Body>> = {
  "a second question": function* () { yield* asks("One?"); yield* asks("Two?"); },
  "a file it reads": function* () { yield* asks(`Ship ${yield* (yield* CI.workspace).readFile("VERSION")}?`); },
  "what another step looked up": function* () { yield* asks((yield* looked) ? "Ship again?" : "Ship?"); },
  "changed files": function* () { if (yield* (yield* CI.workspace).changed(["app/**"])) yield* asks(); },
  "the source's changes": function* () { if (yield* (yield* CI.Source).changed(["app/**"])) yield* asks(); },
  "a stand-in for a plan": function* () { yield* asks(yield* Effect.succeed("Ship 2?").pipe(CI.whenPlanning(() => "Ship?"))); },
  "whether it's a plan": function* () { if ((yield* CI.executionMode) === "plan") yield* asks(); },
  "whether it's forced": function* () { if (!(yield* CI.forced)) yield* asks(); },
  "a secret": function* () { yield* CI.secret("TOKEN"); yield* asks(); },
  "a step that may fail": function* () { yield* asks((yield* CI.optional(looked)) ? "Ship again?" : "Ship?"); },
};
for (const [what, body] of Object.entries(bodies)) test(`${what} before the question asks`, async () => assert.deepEqual(await started(project(body)), ["deploy"]));

const always = CI.always(CI.step("deploy", () => asks()));
test("a step that always runs asks", async () => assert.deepEqual(await started({ deploy: always, default: CI.workflow("ci", function* () { yield* always; }) }), ["deploy"]));

test("only what surely doesn't run may follow it", async () => {
  const module = (before: Body = function* () {}) => {
    const deploy = CI.step("deploy", function* () { yield* before(); yield* asks(); }), live = CI.step("live", function* () { yield* (yield* CI.workspace).exec("go live"); });
    return { deploy, live, default: CI.workflow("ci", function* () { yield* deploy; yield* live; }) };
  };
  const caught: Body = function* () { yield* (yield* CI.workspace).exec("exit 1").pipe(Effect.catch(() => Effect.void)); };
  assert.deepEqual(await started(module(), { reused: ["live"] }), []);
  assert.deepEqual(await started(module(caught), { reused: ["live"] }), []);
  assert.deepEqual(await started(module()), ["deploy"]);
  assert.deepEqual(await started(module(caught)), ["deploy"]);
});
