// The model on its own: what follows from a command, and which of the people's rules some events break.
import * as Aggregate from "@alchemy.run/domain/Aggregate";
import * as DateTime from "effect/DateTime";
import type { Command, Scene } from "../../domain/shipping/scenes.ts";
import { FindOutItWasStopped, GetToTheDeploy, EndDeploy, Land, Live, LoseTrack, Shipping, StartByHand, StopRun } from "../../domain/shipping/shipping.ts";

export type { Command, Scene };
export type Event = Aggregate.EventOf<typeof Live>;
/** Any program that deploys what lands: the model, or the host. `send` comes back once nothing moves any more, with what somebody outside saw meanwhile. */
export interface Implementation { readonly send: (command: Command) => Promise<ReadonlyArray<Event>> }

type State = typeof Live.definition.initial;
const after = (live: State, event: Event) => (Live.definition.evolve[event._tag] as (live: State, event: Event) => State)(live, event);
const follows = (live: State, command: Command) => {
  const told = Aggregate.predict(Live, live, command, { now: DateTime.makeUnsafe(0) });
  if (told._tag !== "Accepted") throw Error(`${command._tag}: ${told._tag}`);
  return told.events as ReadonlyArray<Event>;
};
/** A model's rule takes all its instances. There is one. */
const holding = (rules: typeof Shipping.sometimes, live: State, kept: boolean) => Object.entries(rules).filter(([, holds]) => holds({ Live: [{ state: live }] } as never) === kept).map(([name]) => name);
/** Every event after `from`, and then, once nothing moves, the end. */
const judge = (from: State, events: ReadonlyArray<Event>) => {
  let live = from;
  const broken = new Set<string>();
  for (const event of events) { live = after(live, event); for (const [name, holds] of Object.entries(Live.definition.invariants ?? {})) if (!holds(live)) broken.add(name); }
  for (const name of holding(Shipping.eventually, live, false)) broken.add(name);
  return { live, broken: [...broken] };
};

export const model = (): Implementation => {
  let live = Live.definition.initial;
  return { send: async (command) => { const events = follows(live, command); live = judge(live, events).live; return events; } };
};

/** For people: `DeployStarts Ada`. */
export const say = ({ _tag, ...fields }: { readonly _tag: string }) => { const { from: _, ...rest } = fields as Readonly<Record<string, unknown>>; return [_tag, Object.values(rest).filter((value) => value !== undefined).join(", ")].join(" ").trim(); };
/** What a scene has to say. The rest is for the rules. */
const quiet: ReadonlyArray<Event["_tag"]> = ["Landed", "ReachedItsDeploy", "Announced", "RunStopped", "LostTrack"];
export const told = (events: ReadonlyArray<Event>) => events.filter(({ _tag }) => !quiet.includes(_tag)).map(say).join("; ") || "nothing follows";

/** Line by line. `[]`: just that followed, nothing else, and every rule held. */
export const playScene = async ({ steps }: Scene, implementation: Implementation): Promise<ReadonlyArray<string>> => {
  const wrong: string[] = [], broken = new Set<string>();
  let live = Live.definition.initial;
  for (const [at, step] of steps.entries()) {
    if (step._tag !== "When") continue;
    const next = steps[at + 1], expected = told(next?._tag === "Then" ? next.events as ReadonlyArray<Event> : []), events = await implementation.send(step.command as Command), seen = told(events), now = judge(live, events);
    live = now.live;
    now.broken.forEach((rule) => broken.add(rule));
    if (seen !== expected) wrong.push(`${say(step.command as Command)}: ${seen}. The scene says: ${expected}`);
  }
  return [...wrong, ...broken];
};

type Brings = readonly [commit: string, version: string];
const commands = (commits: ReadonlyArray<Brings>): ReadonlyArray<Command> => commits.flatMap(([commit, version]) => [
  new Land({ commit, version }), new Land({ commit, version, itsRun: "is slow" }), new GetToTheDeploy({ commit }), new StartByHand({ commit }),
  ...(["passes", "fails half way", "its answer gets lost"] as const).map((how) => new EndDeploy({ commit, how })),
  new StopRun({ commit }), new StopRun({ commit, itsDeploy: "may still be at work" }), new LoseTrack({ commit }), new FindOutItWasStopped({ commit }),
]);
/** Every state that some commits can reach, or can in `steps`, whatever happens: the rule each breaks, if any, and the shortest way there. */
const walk = (commits: ReadonlyArray<Brings>, steps = Infinity) => {
  const wrong = new Map<string, string>(), can = new Set<string>(), known = new Map<string, ReadonlyArray<Command>>([[JSON.stringify(Live.definition.initial), []]]), all = commands(commits);
  let next: ReadonlyArray<{ readonly live: State; readonly story: ReadonlyArray<Command> }> = [{ live: Live.definition.initial, story: [] }];
  for (let step = 0; next.length && step < steps; step++) next = next.flatMap(({ live, story }) => all.flatMap((command) => {
    const events = follows(live, command);
    if (!events.length) return [];
    const way = [...story, command], then = judge(live, events), key = JSON.stringify(then.live);
    for (const rule of then.broken) if (!wrong.has(rule)) wrong.set(rule, way.map(say).join("; "));
    if (known.has(key)) return [];
    known.set(key, way);
    holding(Shipping.sometimes, then.live, true).forEach((name) => can.add(name));
    return [{ live: then.live, story: way }];
  }));
  return { ways: [...known.values()], wrong, can };
};
/** The rules agree with each other: the model keeps them all in every state two commits can reach, and three in four steps. */
export const everyState = () => (everything ??= walkAll());
let everything: ReturnType<typeof walkAll> | undefined;
const walkAll = () => {
  const walks = [walk([["Ada", "v1"], ["Bob", "v2"]]), walk([["Ada", "v1"], ["Bob", "v1"]]), walk([["Ada", "v1"], ["Bob", "v2"], ["Cid", "v1"]], 4)];
  return {
    ways: walks.flatMap(({ ways }) => ways), wrong: [...new Map(walks.flatMap(({ wrong }) => [...wrong]))].map(([rule, story]) => `${rule}: ${story}`),
    never: Object.keys(Shipping.sometimes).filter((name) => !walks.some(({ can }) => can.has(name))),
  };
};
