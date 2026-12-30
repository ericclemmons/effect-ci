// Plays the scenes of ../../domain/approvals on any implementation, and every way a push can go.
import * as Aggregate from "@alchemy.run/domain/Aggregate";
import * as DateTime from "effect/DateTime";
import { Answer, Answered, CommitLanded, LandANewerCommit, LandCommit, LetTimePass, LoseTheMachine, MachineLost, NewerCommitLanded, Push, TimePassed, TurnedGreen, TurnedRed } from "../../domain/approvals/approvals.ts";
import type { Command, Scene } from "../../domain/approvals/scenes.ts";
import { host, type Event } from "./host.ts";
import { asking } from "./projects.ts";

/** What everybody can see after each command, oldest first. What nobody comes to any more isn't in it. */
export type Implementation = (commands: ReadonlyArray<Command>) => Promise<ReadonlyArray<ReadonlyArray<Event>>>;
type State = typeof Push.definition.initial;

/** For people: `Asked "Ship it?"`. */
export const say = ({ _tag, ...fields }: { readonly _tag: string }) => [_tag, ...Object.values(fields).filter(value => value !== undefined).map(value => JSON.stringify(value))].join(" ");
const visible: Readonly<Record<Event["_tag"], boolean>> = { Asked: true, WentOnline: true, TakenDown: true, TurnedGreen: true, TurnedRed: true,
  CommitLanded: false, Answered: false, TimePassed: false, MachineLost: false, NewerCommitLanded: false };
const told = (events: ReadonlyArray<Event> = []) => events.filter(({ _tag }) => visible[_tag]).map(say).join("; ") || "nothing follows";

// ── The model, the rules, and today's host ──────────────────────────────────

const after = (push: State, event: Event) => (Push.definition.evolve[event._tag] as (push: State, event: Event) => State)(push, event);
const decide = (push: State, command: Command) => {
  const then = Aggregate.predict(Push, push, command, { now: DateTime.makeUnsafe(0) });
  if (then._tag !== "Accepted") throw Error(`${command._tag}: ${then._tag}`);
  return then.events as ReadonlyArray<Event>;
};
export const model: Implementation = async (commands) => {
  let push = Push.definition.initial;
  return commands.map(command => { const events = decide(push, command); push = events.reduce(after, push); return events; });
};
/** Which of the people's rules these events break. They may come from anywhere. */
export const broken = (events: ReadonlyArray<Event>) => {
  const names = new Set<string>();
  let push = Push.definition.initial;
  for (const event of events) { push = after(push, event); for (const [name, holds] of Object.entries(Push.definition.invariants ?? {})) if (!holds(push)) names.add(name); }
  return [...names];
};

const anHour = 60 * 60 * 1000, takes: Readonly<Record<LetTimePass["time"], number>> = { "an hour": anHour, "7 days": 7 * 24 * anHour };
export const today: Implementation = async ([first, ...rest]) => {
  if (first?._tag !== "LandCommit") throw Error("Nothing asks before a commit lands");
  const { commit, push } = host(), seen: Array<Array<Event>> = [[new CommitLanded({ asks: first.asks, preview: first.preview === true })]];
  let gone = false, over = false, silent: LetTimePass["time"] | undefined;
  const tell = (event: Event) => { if (!over) seen.at(-1)!.push(event); };
  /** On to the next answer. When the scene has no more to say it is over, and the question still waits. */
  const answer = (atMost: number): string | undefined => {
    if (silent) {
      // The wait is over first: it gives up, or only looks after the machine and waits on.
      if (atMost <= takes[silent]) return undefined;
      tell(new TimePassed({ time: silent }));
      silent = undefined;
    }
    const command = rest[seen.length - 1];
    if (!command) { over = true; return undefined; }
    seen.push([]);
    switch (command._tag) {
      case "Answer": tell(new Answered({ says: command.says })); return ({ yes: "approved", no: "rejected", "something unclear": "maybe" } as const)[command.says];
      case "LetTimePass": silent = command.time; return answer(atMost);
      case "LoseTheMachine": tell(new MachineLost()); gone = true; return answer(atMost);
      case "LandANewerCommit": tell(new NewerCommitLanded()); commit({ "app.txt": "2" }); return answer(atMost);
      case "LandCommit": return answer(atMost);
      default: return command satisfies never;
    }
  };
  const { failure } = await push(asking(first), { "app.txt": "1" }, { answer, tell, lost: () => { const was = gone; gone = false; return was; } });
  tell(failure ? new TurnedRed() : new TurnedGreen());
  return seen;
};

// ── What is played on them ──────────────────────────────────────────────────

/** Line by line. `[]`: just that followed, nothing else, and every rule held. */
export const playScene = async ({ steps }: Scene, implementation: Implementation): Promise<ReadonlyArray<string>> => {
  const lines = steps.flatMap((step, at) => { const next = steps[at + 1]; return step._tag === "When" ? [{ command: step.command as Command, then: told(next?._tag === "Then" ? next.events as ReadonlyArray<Event> : []) }] : []; });
  const seen = await implementation(lines.map(({ command }) => command));
  return [...lines.flatMap(({ command, then }, at) => told(seen[at]) === then ? [] : [`${say(command)}: ${told(seen[at])}. The scene says: ${then}`]), ...broken(seen.flat())];
};

const commands: ReadonlyArray<Command> = [...Answer.fields.says.literals.map(says => new Answer({ says })), ...LetTimePass.fields.time.literals.map(time => new LetTimePass({ time })), new LoseTheMachine(), new LandANewerCommit()];
/** Every state a push can reach, and what may happen in it: each once, on the shortest way there. What is only the start of a longer way isn't listed. */
export const everyWay = (first: LandCommit) => {
  // Without a preview nobody asks whether a newer commit landed.
  const keyOf = (push: State) => JSON.stringify(push.preview === "none" ? { ...push, newerLanded: false } : push);
  const start = decide(Push.definition.initial, first).reduce(after, Push.definition.initial), known = new Set([keyOf(start)]), ways: Array<ReadonlyArray<Command>> = [];
  let steps = 0;
  for (let next: ReadonlyArray<{ readonly push: State; readonly way: ReadonlyArray<Command> }> = [{ push: start, way: [first] }]; next.length;) next = next.flatMap(({ push, way }) =>
    commands.flatMap(command => {
      const longer = [...way, command], then = decide(push, command).reduce(after, push), key = keyOf(then), isNew = !known.has(key) && then.ended === "not yet";
      steps++; known.add(key);
      if (!isNew) ways.push(longer);
      return isNew ? [{ push: then, way: longer }] : [];
    }));
  return { states: known.size, steps, ways };
};
/** Undefined when it does what the model does, line by line, and keeps the rules. Otherwise the way that shows it. */
export const asTheModelDoes = async (way: ReadonlyArray<Command>, implementation: Implementation) => {
  const [should, is] = [await model(way), await implementation(way)], rules = [...broken(should.flat()).map(name => `the model breaks: ${name}`), ...broken(is.flat())];
  return rules.length || way.some((_, at) => told(should[at]) !== told(is[at])) ? [...way.map((command, at) => `${say(command)}: ${told(is[at])}${told(should[at]) === told(is[at]) ? "" : `. The model says: ${told(should[at])}`}`), ...rules] : undefined;
};
