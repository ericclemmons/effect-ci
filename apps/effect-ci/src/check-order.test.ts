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
/** What a body does, in order: one use, several beside each other (`CI.all`), or a command of its own. */
type Uses = ReadonlyArray<Use | ReadonlyArray<Use> | "command">
interface Shape { readonly top: Uses; readonly steps: ReadonlyArray<{ readonly uses: Uses; readonly fails: boolean }>; readonly event: readonly [name: string, ref: string] }

const gates: Readonly<Record<string, CI.Condition>> = { main: CI.Condition.ref("refs/heads/main"), push: CI.Condition.event("Push"), queue: CI.Condition.event("MergeQueue") };
const events = [["merge_group", "refs/heads/effect-ci-queue/main/abc"], ["push", "refs/heads/feature"], ["push", "refs/heads/main"]] as const;

/** SEED, COUNT and SIZE try others. */
const seed = Number(process.env.SEED ?? 1), count = Number(process.env.COUNT ?? 3_000), size = Number(process.env.SIZE ?? 4);
const randomShape = (random: () => number, commands = 0): Shape => {
  const pick = <A>(all: ReadonlyArray<A>) => all[Math.floor(random() * all.length)]!;
  const count = 2 + Math.floor(random() * size);
  const uses = (from: number): Uses => {
    const found: Use[] = [];
    for (let to = from + 1; to < count; to++) while (random() < (from < 0 ? 0.55 : 0.4)) {
      found.push({ to, how: [0, 1].flatMap(() => random() < 0.3 ? [pick(["optional", ...Object.keys(gates)])] : []) });
      if (random() < 0.6) break;
    }
    // In any order: a workflow may ask for a step, then for one that uses it.
    const mixed = found.map(use => [random(), use] as const).sort(([a], [b]) => a - b).map(([, use]) => use), out: Array<Uses[number]> = [];
    while (mixed.length) if (from >= 0 && random() < commands) out.push("command"); else out.push(mixed.length > 1 && random() < 0.3 ? mixed.splice(0, 2) : mixed.shift()!);
    return out;
  };
  return { steps: Array.from({ length: count }, (_, index) => ({ uses: uses(index), fails: random() < 0.3 })), top: uses(-1), event: pick(events) };
};

/** What the code says: an optional step may fail, what it needs may not. */
const expected = ({ steps, top }: Shape, event: CI.Event) => {
  const ended = new Map<number, "ok" | "fails" | "needs">(), ran: number[] = [];
  const use = ({ to, how }: Use): boolean => {
    if (how.some(gate => gate in gates && !CIInternal.matchesCondition(gates[gate]!, event))) return true;
    const end = run(to);
    return end === "ok" || (end === "fails" && how.includes("optional"));
  };
  const all = (uses: Uses) => uses.every(each => each === "command" ? true : "to" in each ? use(each) : each.map(use).every(Boolean));
  const run = (id: number) => {
    if (!ended.has(id)) { const ready = all(steps[id]!.uses); if (ready) ran.push(id); ended.set(id, !ready ? "needs" : steps[id]!.fails ? "fails" : "ok"); }
    return ended.get(id)!;
  };
  return { ok: all(top), ran };
};

/** The checks the host makes of it (none: it runs whole, in the code's order), and its steps, each doing `own` last. */
const planned = async ({ steps, top, event: [name, ref] }: Shape, cwd: string, own: (id: number) => Generator<any, void, any>) => {
  const event = CIInternal.eventFromName(name, { provider: "cloudflare", ref })!, made: any[] = [];
  const use = ({ to, how }: Use) => how.reduce((step, each) => each === "optional" ? CI.optional(step) : step.pipe(CI.when(gates[each]!)), made[to]);
  const all = function* (uses: Uses): any { for (const each of uses) yield* each === "command" ? command() : "to" in each ? use(each) : CI.all(each.map(use)); };
  for (let id = steps.length - 1; id >= 0; id--) made[id] = CI.step(`s${id}`, function* (): any {
    yield* all(steps[id]!.uses);
    yield* own(id);
  });
  const module = { default: CI.workflow("ci", function* (): any { yield* all(top); }), ...Object.fromEntries(made.map((step, id) => [`s${id}`, step])) };
  return { event, made, checks: plannedChecks(JSON.parse(JSON.stringify(await planProgram(module, [], cwd, { name, ref }))), event) };
};
const command = function* (): Generator<any, void, any> { yield* (yield* CI.workspace).exec("true"); };

/** Runs each check, and says what the code wouldn't have done. */
const wrong = async (shape: Shape, cwd: string): Promise<string | undefined> => {
  let ran: number[] = [], planning = true;
  const { event, made, checks } = await planned(shape, cwd, function* (id) {
    if (!planning) { ran.push(id); if (shape.steps[id]!.fails) yield* Effect.fail(new Error(`s${id}`)); }
  });
  if (!checks) return undefined;
  planning = false;
  const run = async (check: PlannedCheck) => {
    ran = [];
    const exit = await Effect.runPromiseExit(Effect.provideService(CI.run(CI.workflow("check", function* (): any { yield* made[Number(check.target.slice(1))]; }),
      { output: "silent", ci: true, event, source: { checkout: Effect.succeed(CI.Workspace.local(cwd)) } } as never), MinimumLogLevel, "None"));
    return { ok: exit._tag === "Success", ran };
  };
  const code = expected(shape, event);
  const passed = new Map<string, boolean>();
  let ok = true;
  for (let left = [...checks]; left.length;) {
    const check = left.find(({ after }) => after.every(id => passed.has(id)));
    if (!check) return "checks wait for each other";
    left = left.filter(other => other !== check);
    if (!check.after.every(id => passed.get(id))) { passed.set(check.stepId, false); ok = false; continue; }
    const end = await run(check);
    if (!code.ok && end.ran.some(id => !code.ran.includes(id))) return `${check.stepId} started before what's ahead of it passed`;
    // A host doesn't let an optional check fail yet: the run ends there.
    passed.set(check.stepId, end.ok);
    ok &&= end.ok;
  }
  return ok && !code.ok ? "it passes though the workflow fails" : undefined;
};

/** How a step ends: it fails itself, or because of what it needs. */
type End = "ok" | "waits" | "fails" | "needs";

/** Holds each step open in turn, as an approval that waits, then fails it, as one refused: no check may do what the code
 * couldn't have reached by then, and the checks may not all pass when the code fails. Nothing really runs here. */
const early = async (shape: Shape, cwd: string): Promise<string | undefined> => {
  const { event, checks } = await planned(shape, cwd, command);
  if (!checks) return undefined;
  const { steps, top } = shape, runs = ({ how }: Use) => how.every(gate => !(gate in gates) || CIInternal.matchesCondition(gates[gate]!, event));
  const runner = (stuck: number, how: "waits" | "fails") => {
    const did = new Set<string>(), ended = new Map<number, End>();
    const body = (uses: Uses, name: string) => {
      for (const [index, each] of uses.entries()) {
        if (each === "command") { did.add(`${name}'s command ${index}`); continue; }
        const ends = ("to" in each ? [each] : each).map(one => { const end = runs(one) ? step(one.to) : "ok"; return end !== "fails" ? end : one.how.includes("optional") ? "ok" : "needs"; });
        const end = ends.find(end => end === "needs") ?? ends.find(end => end === "waits");
        if (end) return end;
      }
      return "ok";
    };
    const step = (id: number) => {
      if (!ended.has(id)) { let end: End = body(steps[id]!.uses, `s${id}`); if (end === "ok") { did.add(`s${id}`); if (id === stuck) end = how; } ended.set(id, end); }
      return ended.get(id)!;
    };
    return { did, step, workflow: () => body(top, "ci") };
  };
  const free = runner(-1, "fails");
  free.workflow();
  const order = [...free.did];
  for (const stuck of steps.keys()) for (const how of ["waits", "fails"] as const) {
    const code = runner(stuck, how), end = code.workflow();
    const ended = new Map<string, string>(), did = new Set<string>();
    for (let left = [...checks]; left.length;) {
      const check = left.find(({ after }) => after.every(id => ended.has(id)));
      if (!check) return "checks wait for each other";
      left = left.filter(other => other !== check);
      const own = runner(stuck, how);
      const end = check.after.every(id => ended.get(id) === "ok") ? own.step(Number(check.target.slice(1))) : "waits";
      ended.set(check.stepId, end);
      for (const each of own.did) did.add(each);
    }
    const last = order.indexOf([...code.did].at(-1)!);
    // Known gap: when a step fails halfway in an optional one, a check of its own may still do what came next there. The code had gone past that.
    const first = [...did].find(each => !code.did.has(each) && (how === "waits" || order.indexOf(each) > last));
    if (first) return `${first} runs though s${stuck} ${how}`;
    if (end === "needs" && checks.every(check => ended.get(check.stepId) === "ok")) return `it passes though s${stuck} fails`;
  }
  return undefined;
};

const text = ({ steps, top, event }: Shape) => {
  const one = ({ to, how }: Use) => [`s${to}`, ...how].join("|");
  const uses = (all: Uses) => all.map(each => each === "command" ? each : "to" in each ? one(each) : `all(${each.map(one).join(", ")})`).join("; ");
  return `${event.join(" ")}: ${uses(top)}\n${steps.map((step, id) => `  s${id}${step.fails ? " (fails)" : ""}: ${uses(step.uses)}`).join("\n")}`;
};

const randomFrom = (seed: number) => () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const allRight = async (shapes: ReadonlyArray<Shape>, judge: typeof wrong) => {
  const cwd = mkdtempSync(join(tmpdir(), "effect-ci-order-"));
  try {
    for (const shape of shapes) if (shape.top.length) {
      const problem = await judge(shape, cwd);
      assert.equal(problem, undefined, `${problem}\n${text(shape)}`);
    }
  } finally { rmSync(cwd, { recursive: true, force: true }); }
};

test("the host's checks keep the workflow's order, and lose no failure", async () => {
  const random = randomFrom(seed);
  const fixed: ReadonlyArray<Shape> = [
    // s0 and s3: `ship` and `deploy`; s1 lets the deploy fail; s2, asked for first, is what must pass.
    { event: events[2], top: [2, 0, 3].map(to => ({ to, how: [] })), steps: [{ uses: [{ to: 1, how: [] }, { to: 2, how: [] }], fails: false }, { uses: [{ to: 3, how: ["optional"] }], fails: false }, { uses: [], fails: true }, { uses: [], fails: false }] },
    // s0 uses `pre` and `deploy` beside each other; s1 is `pre`, which asks for s2, the approval, before s3, the deploy.
    { event: events[2], top: [1, 0].map(to => ({ to, how: [] })), steps: [{ uses: [[{ to: 1, how: [] }, { to: 3, how: [] }]], fails: false }, { uses: [{ to: 2, how: [] }, { to: 3, how: [] }], fails: false }, { uses: [], fails: true }, { uses: [], fails: false }] },
    // s0 goes on without the approval s1, then asks for it again beside the deploy, s2: the first time finished, the second didn't.
    { event: events[2], top: [{ to: 1, how: [] }, { to: 0, how: ["optional"] }], steps: [{ uses: [{ to: 1, how: ["optional"] }, [{ to: 1, how: [] }, { to: 2, how: [] }]], fails: false }, { uses: [], fails: true }, { uses: [], fails: false }] },
  ];
  await allRight([...fixed, ...Array.from({ length: count }, () => randomShape(random))], wrong);
});

test("no check does anything while an approval ahead of it waits, or passes when it's refused", async () => {
  const use = (to: number, ...how: string[]) => ({ to, how }), step = (...uses: Uses) => ({ uses, fails: false }), on = events[2], random = randomFrom(seed);
  await allRight([
    // G is the approval. G; a{deploy; G}; deploy; b{build; deploy}
    { event: on, top: [use(4), use(0), use(3), use(1)], steps: [step(use(3), use(4)), step(use(2), use(3)), step(), step(), step()] },
    // G; a{ship{deploy; note{G}}}; b{note}
    { event: on, top: [use(5), use(0), use(1)], steps: [step(use(2)), step(use(3)), step(use(4), use(3)), step(use(5)), step(), step()] },
    // ship{G; deploy}; b{all(ship, deploy)}
    { event: on, top: [use(1), use(0)], steps: [step([use(1), use(2)]), step(use(3), use(2)), step(), step()] },
    // a{ship|queue; optional note{ship{deploy|queue; G; deploy}}}; deploy
    { event: on, top: [use(0), use(3)], steps: [step(use(2, "queue"), use(1, "optional")), step(use(2)), step(use(3, "queue"), use(4), use(3)), step(), step()] },
    // optional a{b{G}}; G; optional b; deploy
    { event: on, top: [use(0, "optional"), use(2), use(1, "optional"), use(3)], steps: [step(use(1)), step(use(2)), step(), step()] },
    // optional a{b{G}; deploy}; G; deploy
    { event: on, top: [use(0, "optional"), use(2), use(3)], steps: [step(use(1), use(3)), step(use(2)), step(), step()] },
    // G; optional a{optional G; all(G, deploy)}
    { event: on, top: [use(1), use(0, "optional")], steps: [step(use(1, "optional"), [use(1), use(2)]), step(), step()] },
    ...Array.from({ length: count }, () => randomShape(random, 0.25)),
  ], early);
});
