// Random workflows: what one process does, against the checks the host makes of the plan, each run by its own target.
// A check never starts before what the workflow puts ahead of it has passed, and no failure is lost.
import * as CI from "@effect-ci/ci";
import * as CIInternal from "@effect-ci/ci/internal";
import * as Effect from "effect/Effect";
import { MinimumLogLevel } from "effect/References";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { planProgram } from "./plan-runtime.ts";
import { plannedChecks, type PlannedCheck } from "./standalone-program.ts";

/** A use of step `to`: optional, or behind a gate. */
interface Use { readonly to: number; readonly how: ReadonlyArray<string> }
interface Shape { readonly top: ReadonlyArray<Use>; readonly steps: ReadonlyArray<{ readonly uses: ReadonlyArray<Use>; readonly fails: boolean }>; readonly event: readonly [name: string, ref: string] }

const gates: Readonly<Record<string, CI.Condition>> = { main: CI.Condition.ref("refs/heads/main"), push: CI.Condition.event("Push"), queue: CI.Condition.event("MergeQueue") };
const events = [["merge_group", "refs/heads/effect-ci-queue/main/abc"], ["push", "refs/heads/feature"], ["push", "refs/heads/main"]] as const;

const randomShape = (random: () => number): Shape => {
  const pick = <A>(all: ReadonlyArray<A>) => all[Math.floor(random() * all.length)]!;
  const count = 2 + Math.floor(random() * 4);
  const uses = (from: number): ReadonlyArray<Use> => {
    const found: Use[] = [];
    for (let to = from + 1; to < count; to++) while (random() < (from < 0 ? 0.55 : 0.4)) {
      found.push({ to, how: [0, 1].flatMap(() => random() < 0.3 ? [pick(["optional", ...Object.keys(gates)])] : []) });
      if (random() < 0.6) break;
    }
    // In any order: a workflow may ask for a step, then for one that uses it.
    return found.map(use => [random(), use] as const).sort(([a], [b]) => a - b).map(([, use]) => use);
  };
  return { steps: Array.from({ length: count }, (_, index) => ({ uses: uses(index), fails: random() < 0.3 })), top: uses(-1), event: pick(events) };
};

/** What the code says: a failure goes up until something optional takes it. */
const expected = ({ steps, top }: Shape, event: CI.Event) => {
  const ended = new Map<number, boolean>(), ran: number[] = [];
  const use = ({ to, how }: Use): boolean => how.some(gate => gate in gates && !CIInternal.matchesCondition(gates[gate]!, event)) || run(to) || how.includes("optional");
  const run = (id: number): boolean => {
    if (!ended.has(id)) { const ready = steps[id]!.uses.every(use); if (ready) ran.push(id); ended.set(id, ready && !steps[id]!.fails); }
    return ended.get(id)!;
  };
  return { ok: top.every(use), ran };
};

const wrong = async (shape: Shape, cwd: string): Promise<string | undefined> => {
  const { steps, top, event: [name, ref] } = shape, event = CIInternal.eventFromName(name, { provider: "cloudflare", ref })!;
  let ran: number[] = [], planning = true;
  const made: any[] = [];
  const use = ({ to, how }: Use) => how.reduce((step, each) => each === "optional" ? CI.optional(step) : step.pipe(CI.when(gates[each]!)), made[to]);
  for (let id = steps.length - 1; id >= 0; id--) made[id] = CI.step(`s${id}`, function* (): any {
    for (const each of steps[id]!.uses) yield* use(each);
    if (!planning) { ran.push(id); if (steps[id]!.fails) yield* Effect.fail(new Error(`s${id}`)); }
  });
  const module = { default: CI.workflow("ci", function* (): any { for (const each of top) yield* use(each); }), ...Object.fromEntries(made.map((step, id) => [`s${id}`, step])) };
  const checks = plannedChecks(JSON.parse(JSON.stringify(await planProgram(module, [], cwd, { name, ref }))), event);
  // It runs whole, in the code's order.
  if (!checks) return undefined;
  planning = false;
  const run = async (check: PlannedCheck) => {
    ran = [];
    const exit = await Effect.runPromiseExit(Effect.provideService(CI.run(CI.workflow("check", function* (): any { yield* made[Number(check.target.slice(1))]; }),
      { output: "silent", ci: true, event, source: { checkout: Effect.succeed(CI.Workspace.local(cwd)) } } as never), MinimumLogLevel, "None"));
    return { ok: exit._tag === "Success", ran };
  };
  const code = expected(shape, event);
  // Known gap: with no failure, the code has it earlier, in an optional step. A plan can't tell that this one fails halfway.
  const calm = expected({ ...shape, steps: steps.map(step => ({ ...step, fails: false })) }, event).ran;
  const early = (id: number) => !code.ran.includes(id) && calm.indexOf(id) > calm.indexOf(code.ran.at(-1)!);
  const passed = new Map<string, boolean>();
  let ok = true;
  for (let left = [...checks]; left.length;) {
    const check = left.find(({ after }) => after.every(id => passed.has(id)));
    if (!check) return "checks wait for each other";
    left = left.filter(other => other !== check);
    if (!check.after.every(id => passed.get(id))) { passed.set(check.stepId, false); ok = false; continue; }
    const end = await run(check);
    if (!code.ok && end.ran.some(early)) return `${check.stepId} started before what's ahead of it passed`;
    passed.set(check.stepId, end.ok || check.optional);
    ok &&= end.ok || check.optional;
  }
  return ok && !code.ok ? "it passes though the workflow fails" : undefined;
};

const text = ({ steps, top, event }: Shape) => {
  const uses = (all: ReadonlyArray<Use>) => all.map(({ to, how }) => [`s${to}`, ...how].join("|")).join("; ");
  return `${event.join(" ")}: ${uses(top)}\n${steps.map((step, id) => `  s${id}${step.fails ? " (fails)" : ""}: ${uses(step.uses)}`).join("\n")}`;
};

test("the host's checks keep the workflow's order, and lose no failure", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "effect-ci-order-"));
  // SEED and COUNT try others.
  let seed = Number(process.env.SEED ?? 1);
  const random = () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  try {
    const fixed: ReadonlyArray<Shape> = [
      // s0 and s3: `ship` and `deploy`; s1 lets the deploy fail; s2, asked for first, is what must pass.
      { event: events[2], top: [2, 0, 3].map(to => ({ to, how: [] })), steps: [{ uses: [{ to: 1, how: [] }, { to: 2, how: [] }], fails: false }, { uses: [{ to: 3, how: ["optional"] }], fails: false }, { uses: [], fails: true }, { uses: [], fails: false }] },
    ];
    for (const shape of [...fixed, ...Array.from({ length: Number(process.env.COUNT ?? 3_000) }, () => randomShape(random))]) if (shape.top.length) {
      const problem = await wrong(shape, cwd);
      assert.equal(problem, undefined, `${problem}\n${text(shape)}`);
    }
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});
