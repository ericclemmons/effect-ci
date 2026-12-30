// Plays the scenes of ../../domain/landing on any implementation, also while things go wrong, and random orders that it compares with the model.
import * as Arbitrary from "effect/Arbitrary";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { FinishChecks, PushToMain, StopChecks } from "../../domain/landing/landing.ts";
import type { Command, Event, Implementation, Scene, Start, Trouble } from "./contract.ts";
import { judge } from "./judge.ts";
import { model } from "./model.ts";

/** For people: `Landed login`. Of an event only what a scene says of it. */
export const say = (what: Event | Command | { readonly _tag: string }) => {
  const { _tag, about: _, commit, onTopOf, mainWas: __, ...rest } = what as { readonly _tag: string } & Readonly<Record<string, unknown>>;
  return [_tag, [...Object.values(rest).filter((value) => value !== undefined), ...("change" in rest ? _tag === "PushToMain" && onTopOf ? [`on top of ${String(onTopOf)}`] : [] : commit ? [commit] : [])].join(", ")].join(" ").trim();
};
/** What a scene has to say. The rest is for the rules. */
const tells = ({ _tag }: Event) => _tag === "Landed" || _tag === "Refused" || _tag === "LeftMain";

/** Line by line. `[]`: just that followed, nothing else, and every rule held. */
export const playScene = async ({ steps }: Scene, implementation: Implementation): Promise<ReadonlyArray<string>> => {
  const wrong: string[] = [];
  let from = 0;
  for (const [at, step] of steps.entries()) {
    if (step._tag !== "When") continue;
    await implementation.send(step.command as Command);
    const next = steps[at + 1], expected = next?._tag === "Then" ? next.events.map((event) => say(event as Event)) : [], seen = implementation.seen().slice(from).filter(tells).map(say);
    from = implementation.seen().length;
    if (seen.join("; ") !== expected.join("; ")) wrong.push(`${say(step.command as Command)}: ${seen.join("; ") || "nothing follows"}. The scene says: ${expected.join("; ") || "nothing follows"}`);
  }
  await implementation.settle?.();
  const late = implementation.seen().slice(from).filter(tells).map(say);
  return [...wrong, ...late.map((what) => `Only once everything is over: ${what}`), ...judge(implementation.seen()).broken];
};

/** Who is on main and who hears no, in the order it happened. */
const endOf = (events: ReadonlyArray<Event>) => (["Landed", "Refused"] as const).map((tag) => events.filter(({ _tag }) => _tag === tag).map(say).join("; ")).filter(Boolean).join("; ") || "nothing happens";

/** The same scene once for every call to the outside: it fails, only its answer is lost, or the host restarts right after it. However it goes, it ends as the scene says. */
export const whileThingsGoWrong = async ({ steps }: Scene, start: Start, queue: boolean) => {
  const failed = new Map<string, string>(), end = endOf(steps.flatMap((step) => (step._tag === "Then" ? step.events as ReadonlyArray<Event> : [])));
  const around = steps.some((step) => step._tag === "When" && (step.command as Command)._tag === "PushAroundTheHost");
  let tried = 0;
  // Until the scene is over before that call.
  for (const where of around ? ["queue", "run"] as const : ["queue"] as const) for (let atCall = 1, before = -1; before !== tried; atCall++) {
    before = tried;
    for (const what of ["fails", "answer lost", "restart"] as const) {
      const implementation = start({ queue, trouble: { atCall, what, in: where } satisfies Trouble });
      for (const step of steps) if (step._tag === "When") await implementation.send(step.command as Command);
      await implementation.settle?.();
      const went = implementation.wentWrong?.();
      if (!went) continue;
      tried++;
      const here = endOf(implementation.seen()), said = [...(here === end ? [] : [`it ends as: ${here}`]), ...judge(implementation.seen()).broken].join("; ");
      if (said && !failed.has(said)) failed.set(said, went);
    }
  }
  return { tried, failed: [...failed].map(([said, went]) => `${said}, when the host's ${went}`) };
};

// ── Random orders of commands ───────────────────────────────────────────────

const name = Schema.Literals(["login", "search", "prices"]), change = Arbitrary.schema(name), maybe = Arbitrary.map(Arbitrary.schema(Schema.Literals(["", "", "login", "search", "prices"])), (one) => one || undefined);
const push = Arbitrary.map(Arbitrary.all({ change, onTopOf: maybe, sameLineAs: maybe }), ({ change, onTopOf, sameLineAs }) =>
  new PushToMain({ change, ...(onTopOf ? { onTopOf } : {}), ...(sameLineAs && sameLineAs !== change ? { sameLineAs } : {}) }));
const finish = Arbitrary.map(Arbitrary.all({ change, result: Arbitrary.schema(FinishChecks.fields.result), onlyWith: maybe }), ({ onlyWith, ...rest }) => new FinishChecks({ ...rest, ...(onlyWith && onlyWith !== rest.change ? { onlyWith } : {}) }));
const command = Arbitrary.flatMap(Arbitrary.schema(Schema.Literals(["push", "push", "finish", "finish", "finish", "stop"])), (kind): Arbitrary.Arbitrary<Command> =>
  kind === "push" ? push : kind === "finish" ? finish : Arbitrary.map(change, (change) => new StopChecks({ change })));
const orders: Arbitrary.Arbitrary<ReadonlyArray<Command>> = Arbitrary.array(command, { maxLength: 12 });

/** Every order has to go as the model says, line by line. Undefined, or the shortest that doesn't. */
export const asTheModelDoes = async (start: Start, options: { readonly runs: number; readonly queue: boolean; readonly seed?: number }) => {
  const play = async (order: ReadonlyArray<Command>) => {
    const here = start(options), there = model(options), lines: string[] = [];
    let same = true;
    for (const command of order) {
      const from = [here.seen().length, there.seen().length] as const;
      await here.send(command); await there.send(command);
      const [is, should] = [here.seen().slice(from[0]), there.seen().slice(from[1])].map((events) => events.filter(tells).map(say).join("; "));
      lines.push(say(command), ...(is ? [`    → ${is}`] : []));
      if (is !== should) { lines.push(`    the model says: ${should || "nothing follows"}`); same = false; break; }
    }
    return { same, lines };
  };
  const result = await Effect.runPromise(Arbitrary.checkEffect(orders, (order) => Effect.promise(async () => (await play(order)).same), { runs: options.runs, seed: options.seed ?? 1, size: 12, maxShrinks: 1000 }));
  return result._tag === "Falsified" ? (await play(result.shrunkInput)).lines : result._tag === "Passed" ? undefined : [String(result._tag)];
};
