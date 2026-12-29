// Plays scenes and random orders against any implementation, and holds what was seen to the rules.
import * as Arbitrary from "effect/Arbitrary";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Schema from "effect/Schema";
import { FinishChecks, Landing, Main, PushToMain } from "../../domain/landing-typed/landing.ts";
import type { Command, Event, Implementation, Scene, Start } from "./contract.ts";
import { model } from "./model.ts";

type State = typeof Main.definition.initial;
// The rules, as Alchemy keeps them. A model's rule takes all its instances; there is one main.
const always = Main.definition.invariants ?? {}, inTheEnd = Landing.eventually, canHappen = Landing.sometimes;
const those = (rules: typeof canHappen, main: State, kept: boolean) =>
  Object.entries(rules).filter(([, holds]) => holds({ Main: [{ state: main }] } as never) === kept).map(([name]) => name);

/** `login lands` for people. */
export const say = ({ _tag, ...what }: Event | Command) => `${_tag} ${Object.values(what).join(", ")}`;

/** Which rules do these events break? It needs nothing but the events: they may come from a log. */
export const judge = (events: ReadonlyArray<Event>) => {
  let main = Main.definition.initial;
  const broken = new Set<string>();
  for (const event of events) {
    main = (Main.definition.evolve[event._tag] as (main: State, event: Event) => State)(main, event);
    for (const [name, holds] of Object.entries(always)) if (!holds(main)) broken.add(name);
  }
  for (const name of those(inTheEnd, main, false)) broken.add(name);
  return { main, broken: [...broken], happened: those(canHappen, main, true) };
};

/** One scene. `[]`: it went as it says, and kept every rule. */
export const playScene = async ({ steps }: Scene, implementation: Implementation, restartAfter?: number): Promise<ReadonlyArray<string>> => {
  const wrong: string[] = [];
  let from = 0;
  for (const step of steps) {
    if (step._tag === "When") { from = implementation.seen().length; await implementation.send(step.command as Command, step === steps[0] && restartAfter ? { atCall: restartAfter, what: "restart" } : undefined); continue; }
    // These, in this order, since the last `when`. Others may be in between.
    let at = from;
    const seen = implementation.seen();
    for (const expected of step.events) {
      const found = seen.findIndex((event, index) => index >= at && Equal.equals(event, expected));
      if (found < 0) { wrong.push(`It should follow, and doesn't: ${say(expected as Event)}`); break; }
      at = found + 1;
    }
  }
  return [...wrong, ...judge(implementation.seen()).broken];
};

/** The same scene again and again, with a restart after its first call to the outside, its second, … */
export const playSceneWithRestarts = async (scene: Scene, start: Start) => {
  const wrong: Array<{ readonly after: string; readonly wrong: ReadonlyArray<string> }> = [];
  for (let calls = 1; ; calls++) {
    const implementation = start(), found = await playScene(scene, implementation, calls), [after] = implementation.wentWrong?.() ?? [];
    if (!after) return { restarts: calls - 1, wrong };
    if (found.length) wrong.push({ after, wrong: found });
  }
};

// ── Random orders ───────────────────────────────────────────────────────────

const change = Arbitrary.schema(Schema.Literals(["login", "search", "prices"]));
const push = Arbitrary.map(Arbitrary.all({ change }), (input) => new PushToMain(input));
const finish = Arbitrary.map(Arbitrary.all({ change, result: Arbitrary.schema(FinishChecks.fields.result) }), (input) => new FinishChecks(input));
const command = Arbitrary.flatMap(Arbitrary.schema(Schema.Literals(["push", "finish"])), (kind): Arbitrary.Arbitrary<Command> => (kind === "push" ? push : finish));
/** After so many calls. Three times out of four: not at all. */
const restart = Arbitrary.flatMap(Arbitrary.schema(Schema.Literals([1, 2, 3, 4])), (one) => (one < 4 ? Arbitrary.Constant(0) : Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 40 })))));
type Move = { readonly command: Command; readonly restartAfter: number };
const anyOrder: Arbitrary.Arbitrary<ReadonlyArray<Move>> = Arbitrary.array(Arbitrary.all({ command, restartAfter: restart }), { maxLength: 14 });

/** What became of everybody. The rules say what must never be; the model also says what should have been. */
export const endOf = ({ changes }: State) => changes.map(({ name, landedOnTopOf, refused, deploys }) => `${name} ${landedOnTopOf ? "landed" : refused ? "is refused" : "waits"}${deploys ? " and is deployed" : ""}`).join(", ");
const tell = async (order: ReadonlyArray<Move>, implementation: Implementation) => {
  const lines: string[] = [];
  for (const { command, restartAfter } of order) {
    const from = implementation.seen().length, before = implementation.wentWrong?.().length;
    await implementation.send(command, restartAfter ? { atCall: restartAfter, what: "restart" } : undefined);
    const wrong = implementation.wentWrong?.().slice(before) ?? [];
    lines.push(say(command), ...implementation.seen().slice(from).map((event) => `    → ${say(event)}`), ...wrong.map((what) => `    × ${what}`));
  }
  const { main, broken, happened } = judge(implementation.seen()), twin = model();
  for (const { command } of order) await twin.send(command);
  const here = endOf(main), there = endOf(judge(twin.seen()).main);
  return { lines, broken: here === there ? broken : [...broken, `It ends as: ${here}. In the model: ${there}`], happened };
};

/** Until a rule breaks. Then Effect makes that story as short as it can. */
export const inAnyOrder = async (start: Start, options: { readonly runs: number; readonly seed?: number; readonly restarts: boolean }) => {
  const happened = new Set<string>();
  const play = (order: ReadonlyArray<Move>) => tell(options.restarts ? order : order.map(({ command }) => ({ command, restartAfter: 0 })), start());
  const result = await Effect.runPromise(Arbitrary.checkEffect(anyOrder, (order) => Effect.promise(async () => {
    const story = await play(order);
    for (const name of story.happened) happened.add(name);
    return !story.broken.length;
  }), { runs: options.runs, seed: options.seed ?? 1, size: 14, maxShrinks: 2000 }));
  return {
    runs: "runs" in result ? result.runs : 0,
    neverHappened: result._tag === "Passed" ? Object.keys(canHappen).filter((name) => !happened.has(name)) : [],
    shortest: result._tag === "Falsified" ? await play(result.shrunkInput) : undefined,
  };
};
