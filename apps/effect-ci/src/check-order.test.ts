// Random workflows: what one process does, against the checks the host makes of the plan, each run by its own target.
// A check never starts before what the workflow puts ahead of it has passed, and no failure is lost.
import * as CI from "@effect-ci/ci";
import * as CIInternal from "@effect-ci/ci/internal";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { MinimumLogLevel } from "effect/References";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { planProgram } from "./plan-runtime.ts";
import { type NextChecks, splitPlan, type PlannedCheck } from "./standalone-program.ts";

/** A use of step `to`: optional, behind a gate, or with its failure caught. */
interface Use { readonly to: number; readonly how: ReadonlyArray<string> }
/** The second in a finalizer of the first; or the first in a fork, joined after the second. */
interface Pair { readonly pair: "finally" | "fork"; readonly uses: readonly [Use, Use] }
/** What a body does, in order: one use, several beside each other (`CI.all`), a pair, or a command of its own. */
type Uses = ReadonlyArray<Use | ReadonlyArray<Use> | Pair | "command">
interface Shape { readonly top: Uses; readonly steps: ReadonlyArray<{ readonly uses: Uses; readonly fails: boolean | "crashes" }>; readonly event: readonly [name: string, ref: string] }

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
      found.push({ to, how: [0, 1].flatMap(() => random() < 0.3 ? [pick(["optional", "caught", ...Object.keys(gates)])] : []) });
      if (random() < 0.6) break;
    }
    // In any order: a workflow may ask for a step, then for one that uses it.
    const mixed = found.map(use => [random(), use] as const).sort(([a], [b]) => a - b).map(([, use]) => use), out: Array<Uses[number]> = [];
    while (mixed.length) if (from >= 0 && random() < commands) out.push("command"); else {
      if (mixed.length < 2 || random() > 0.4) { out.push(mixed.shift()!); continue; }
      const uses = mixed.splice(0, 2) as [Use, Use], kind = random();
      out.push(kind < 0.5 ? uses : { pair: kind < 0.75 ? "finally" : "fork", uses });
    }
    return out;
  };
  return { steps: Array.from({ length: count }, (_, index) => ({ uses: uses(index), fails: random() < 0.3 && (random() < 0.25 ? "crashes" as const : true) })), top: uses(-1), event: pick(events) };
};

/** What the code says: an optional step may fail, what it needs may not, unless the code catches that. */
const expected = ({ steps, top }: Shape, event: CI.Event) => {
  const ended = new Map<number, "ok" | "fails" | "needs" | "crashes">(), ran: number[] = [];
  /** Steps that went on without one they need. */
  const unmet = new Set<number>();
  /** Steps that use one that crashed: nothing goes on from that. */
  const crashed = new Set<number>();
  const use = ({ to, how }: Use, by = -1): boolean => {
    if (how.some(gate => gate in gates && !CIInternal.matchesCondition(gates[gate]!, event))) return true;
    const end = run(to);
    if (end === "crashes") { crashed.add(by); return false; }
    if (end === "needs" || (end === "fails" && !how.includes("optional"))) unmet.add(by);
    return end === "ok" || (end === "fails" && how.includes("optional")) || how.includes("caught");
  };
  const all = (uses: Uses, by?: number) => uses.every(each => each === "command" ? true : "pair" in each
    // What a finalizer asks for may fail, but not crash.
    ? each.pair === "finally" ? [use(each.uses[0], by), use(each.uses[1], by) || !crashed.has(by ?? -1)].every(Boolean) : [use(each.uses[0], by), use(each.uses[1], by)].every(Boolean)
    : "to" in each ? use(each, by) : each.map(one => use(one, by)).every(Boolean));
  const run = (id: number) => {
    // Its own error, that no command gave, counts as theirs when one it needs failed.
    if (!ended.has(id)) { const ready = all(steps[id]!.uses, id); if (ready) ran.push(id); ended.set(id, !ready ? crashed.has(id) ? "crashes" : "needs" : steps[id]!.fails === "crashes" ? "crashes" : steps[id]!.fails ? unmet.has(id) ? "needs" : "fails" : "ok"); }
    return ended.get(id)!;
  };
  return { ok: all(top), ran };
};

/** What the host runs of it (none: it runs whole, in the code's order), given what failed, and its steps, each doing `own` last. */
const planned = async ({ steps, top, event: [name, ref] }: Shape, cwd: string, own: (id: number) => Generator<any, void, any>) => {
  const event = CIInternal.eventFromName(name, { provider: "cloudflare", ref })!, made: any[] = [];
  const use = ({ to, how }: Use) => {
    const step = how.reduce((step, each) => each === "caught" ? step : each === "optional" ? CI.optional(step) : step.pipe(CI.when(gates[each]!)), made[to]);
    return how.includes("caught") ? step.pipe(Effect.catch(() => Effect.void)) : step;
  };
  const pair = function* ({ pair, uses: [first, second] }: Pair): any {
    if (pair === "finally") return yield* use(first).pipe(Effect.ensuring(Effect.ignore(use(second))));
    const fork: any = yield* Effect.forkChild(use(first));
    yield* use(second);
    yield* Fiber.join(fork);
  };
  const all = function* (uses: Uses): any { for (const each of uses) yield* each === "command" ? command() : "pair" in each ? pair(each) : "to" in each ? use(each) : CI.all(each.map(use)); };
  for (let id = steps.length - 1; id >= 0; id--) made[id] = CI.step(`s${id}`, function* (): any {
    yield* all(steps[id]!.uses);
    yield* own(id);
  });
  const module = { default: CI.workflow("ci", function* (): any { yield* all(top); }), ...Object.fromEntries(made.map((step, id) => [`s${id}`, step])) };
  const next = async (failed: ReadonlyArray<CIInternal.FailedCheck>) => {
    const plan = splitPlan(JSON.parse(JSON.stringify(await planProgram(module, [], cwd, { name, ref }, failed))), event);
    return plan && "checks" in plan ? plan : plan?.made.length === 0 ? { checks: [], passes: true, asked: [] } : undefined;
  };
  return { event, made, next };
};
const stopped = new Error("a needed step failed");
/** How a step ends: it fails itself, or because of what it needs; or its check stops at a step only it runs (`--needs`). */
type End = "ok" | "waits" | "fails" | "needs" | "stops" | "crashes";
/** Runs the checks as the host does: `run` each once what it comes after passed, and ask again when one fails. Whether the run passes. */
const host = async (first: NextChecks, next: (failed: ReadonlyArray<CIInternal.FailedCheck>) => Promise<NextChecks | undefined>, run: (check: PlannedCheck) => Promise<End> | End) => {
  const ended = new Map<string, End>(), failed: CIInternal.FailedCheck[] = [];
  let now = first, lost = false;
  for (;;) {
    const check = now.checks.find(({ stepId, after }) => !ended.has(stepId) && after.every(id => ended.get(id) === "ok"));
    if (!check) break;
    const end = await run(check), own = end === "fails";
    ended.set(check.stepId, end);
    if (end === "ok" || end === "waits") continue;
    failed.push({ id: check.stepId, own, ...(end === "stops" || end === "crashes" ? { stuck: true as const } : {}) });
    if (end !== "stops" && end !== "crashes" && (check.recovers === "any" || (own && check.recovers))) now = (await next(failed))!;
    else lost = true;
  }
  return !lost && now.passes && now.checks.every(({ stepId }) => ended.get(stepId) === "ok") && [...ended.keys()].every(id => now.asked.includes(id));
};
const command = function* (): Generator<any, void, any> { yield* (yield* CI.workspace).exec("true"); };

/** Runs each check, and says what differs from the code. */
const wrong = async (shape: Shape, cwd: string): Promise<string | undefined> => {
  let ran: number[] = [], planning = true;
  const { event, made, next } = await planned(shape, cwd, function* (id) {
    if (!planning) { ran.push(id); if (shape.steps[id]!.fails === "crashes") throw new Error(`s${id}`); if (shape.steps[id]!.fails) yield* Effect.fail(new Error(`s${id}`)); }
  });
  const first = await next([]);
  if (!first) return "it runs whole";
  const code = expected(shape, event);
  let early: string | undefined;
  const all = new Set<number>();
  const ok = await host(first, async failed => { planning = true; return next(failed); }, async check => {
    ran = []; planning = false;
    let own = false, stops = false;
    const exit = await Effect.runPromiseExit(Effect.provideService(CI.run(CI.workflow("check", function* (): any { for (const id of [check.stepId, ...check.needs ?? []]) yield* made[Number(id.slice(1))]; }),
      { output: "silent", ci: true, event, onEvent: (seen: CI.RuntimeEvent) => { if (seen.type !== "step.status") return; if (seen.stepId === check.stepId) own = seen.status === "failed"; },
        source: { checkout: Effect.succeed(CI.Workspace.local(cwd)) } } as never).pipe(Effect.provideService(CIInternal.StepsNeeded, { ids: check.needs ?? [], failed: () => { stops = true; } })), MinimumLogLevel, "None"));
    if (ran.some(id => !code.ran.includes(id))) early ??= `${check.stepId} started before what's ahead of it passed`;
    for (const id of ran) all.add(id);
    return exit._tag === "Success" ? "ok" : stops ? "stops" : Cause.hasDies(exit.cause) ? "crashes" : own ? "fails" : "needs";
  });
  return early ?? (ok !== code.ok ? ok ? "it passes though the workflow fails" : "it fails though the workflow passes" : ok && code.ran.some(id => !all.has(id)) ? "it skips a step" : undefined);
};

/** Holds each step open in turn, as an approval that waits, then fails it, as one refused: no check may do what the code
 * couldn't have reached by then, and the run passes only if the code does. Nothing really runs here. */
const early = async (shape: Shape, cwd: string): Promise<string | undefined> => {
  const { event, next } = await planned(shape, cwd, command), first = await next([]);
  if (!first) return "it runs whole";
  const { steps, top } = shape, runs = ({ how }: Use) => how.every(gate => !(gate in gates) || CIInternal.matchesCondition(gates[gate]!, event));
  const runner = (stuck: number, how: "waits" | "fails", needs: ReadonlyArray<string> = []) => {
    const did = new Set<string>(), ended = new Map<number, End>();
    const body = (uses: Uses, name: string): End => {
      for (const [index, each] of uses.entries()) {
        if (each === "command") { did.add(`${name}'s command ${index}`); continue; }
        const several = "to" in each ? [each] : "pair" in each ? each.uses : each;
        const one = (one: Use): End => { const end = runs(one) ? step(one.to) : "ok"; return end === "waits" || end === "ok" ? end : one.how.includes("caught") || (end === "fails" && one.how.includes("optional")) ? "ok" : "needs"; };
        let end: End | undefined;
        if ("pair" in each) {
          const first = one(several[0]!);
          // The finalizer only starts once the first ended, and may fail. A fork is joined last.
          if (each.pair === "finally") end = first === "waits" ? first : one(several[1]!) === "waits" ? "waits" : first === "ok" ? undefined : first;
          else { const second = one(several[1]!); end = second === "ok" ? first === "ok" ? undefined : first : second; }
          if (end) return end;
          continue;
        }
        const ends = several.map(one);
        // What runs beside it ends first.
        end = ends.find(end => end === "waits") ?? ends.find(end => end === "needs");
        if (end) return end;
      }
      return "ok";
    };
    const step = (id: number): End => {
      if (!ended.has(id)) { let end = body(steps[id]!.uses, `s${id}`); if (end === "ok") { did.add(`s${id}`); if (id === stuck) end = how; } ended.set(id, end); if ((end === "fails" || end === "needs") && needs.includes(`s${id}`)) throw stopped; }
      return ended.get(id)!;
    };
    return { did, step, workflow: () => body(top, "ci") };
  };
  for (const stuck of steps.keys()) for (const how of ["waits", "fails"] as const) {
    const code = runner(stuck, how), end = code.workflow(), did = new Set<string>();
    const ok = await host(first, next, check => {
      const own = runner(stuck, how, check.needs);
      let end: End;
      try { end = own.step(Number(check.stepId.slice(1))); for (const id of check.needs ?? []) if (end === "ok") end = own.step(Number(id.slice(1))); } catch (error) { if (error !== stopped) throw error; end = "stops"; }
      for (const each of own.did) did.add(each);
      return end;
    });
    const extra = [...did].find(each => !code.did.has(each));
    if (extra) return `${extra} runs though s${stuck} ${how}`;
    if (ok !== (end === "ok")) return `it ${ok ? "passes" : "fails"} though s${stuck} ${how} and the workflow doesn't`;
    const skipped = ok && [...code.did].find(each => !did.has(each));
    if (skipped) return `${skipped} never runs though s${stuck} ${how}`;
  }
  return undefined;
};

const text = ({ steps, top, event }: Shape) => {
  const one = ({ to, how }: Use) => [`s${to}`, ...how].join("|");
  const uses = (all: Uses) => all.map(each => each === "command" ? each : "pair" in each ? `${each.pair}(${each.uses.map(one).join(", ")})` : "to" in each ? one(each) : `all(${each.map(one).join(", ")})`).join("; ");
  return `${event.join(" ")}: ${uses(top)}\n${steps.map((step, id) => `  s${id}${step.fails ? ` (${step.fails === true ? "fails" : step.fails})` : ""}: ${uses(step.uses)}`).join("\n")}`;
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
