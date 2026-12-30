// Which of the people's rules do these facts break? `facts`: what somebody outside the host saw happen, in their words.
import { candidate, canHappen, withAQueue } from "../../domain/landing/rules.ts";
import { Model } from "./machine.ts";

export type Fact = { readonly aggregate: string; readonly id: string; readonly event: { readonly _tag: string; readonly [field: string]: unknown } };
const plain = ({ id, state }: Thing) => ({ ...state, id });
type Thing = { readonly id: string; state: any };
const things = Object.fromEntries((Model as any).aggregates.map((thing: any) => [thing.aggregateName, thing.definition]));

/** What still holds while somebody pushes around the host (see the top of rules.ts). */
const always = new Set([...Object.keys(candidate), ...Object.keys(withAQueue)]);
/** What has to be able to happen, with a queue or without. */
export const mustHappen = (queue: boolean) => Object.keys(canHappen).filter(name => !name.startsWith(queue ? "Without a queue" : "With a queue"));
export const look = (facts: ReadonlyArray<Fact>, { aroundTheHost = false, queue = true } = {}) => {
  const skipped = (rule: string) => aroundTheHost && !always.has(rule) || !queue && rule in withAQueue;
  const broken = new Set<string>(), all: Record<string, Thing[]> = Object.fromEntries(Object.keys(things).map(name => [name, []]));
  const one = (aggregate: string, id: string) => all[aggregate]!.find(thing => thing.id === id) ?? all[aggregate]![all[aggregate]!.push({ id, state: things[aggregate].initial }) - 1]!;
  // The rules of each thing, after everything that happens to it.
  for (const { aggregate, id, event } of facts) {
    const thing = one(aggregate, id), { evolve, invariants = {} } = things[aggregate];
    if (!evolve[event._tag]) { broken.add(`There is no word for ${event._tag}`); continue; }
    thing.state = evolve[event._tag](thing.state, event);
    for (const [rule, holds] of Object.entries<any>(invariants)) if (!skipped(rule) && !holds(thing.state)) broken.add(rule);
    // A commit somebody names is a candidate, also when nobody ever checked it.
    for (const commit of [event.about, event.onTopOf, event.to]) if (typeof commit === "string") one("Candidate", commit);
  }
  // Now that everything is at rest: the rules about several things, and what must have followed by now.
  for (const [rule, { over, holds }] of Object.entries<any>((Model as any).relations)) {
    if (skipped(rule)) continue;
    const choices = Object.entries<any>(over).reduce<any[]>((picked, [as, { aggregateName }]) => picked.flatMap(chosen => all[aggregateName]!.filter(thing => !Object.values(chosen).includes(thing)).map(thing => ({ ...chosen, [as]: thing }))), [{}]);
    if (!choices.every(holds)) broken.add(rule);
  }
  if (!aroundTheHost) for (const [rule, holds] of Object.entries<any>((Model as any).eventually)) if (!holds(all)) broken.add(rule);
  return { broken: [...broken], happened: Object.entries<any>(canHappen).filter(([, holds]) => holds({ changes: all["Change"]!.map(plain), candidates: all["Candidate"]!.map(plain) })).map(([name]) => name) };
};
