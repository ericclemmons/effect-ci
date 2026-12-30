// Which of the people's rules do these events break? It needs nothing but the events: they may come from a log.
import { Landing, Main } from "../../domain/landing/landing.ts";
import type { Event } from "./contract.ts";

export type State = typeof Main.definition.initial;
/** A model's rule takes all its instances. There is one main. */
const holding = (rules: typeof Landing.sometimes, main: State, kept: boolean) =>
  Object.entries(rules).filter(([, holds]) => holds({ Main: [{ state: main }] } as never) === kept).map(([name]) => name);

export const after = (main: State, event: Event) => (Main.definition.evolve[event._tag] as (main: State, event: Event) => State)(main, event);
export const brokenNow = (main: State) => Object.entries(Main.definition.invariants ?? {}).filter(([, holds]) => !holds(main)).map(([name]) => name);
export const brokenAtRest = (main: State) => holding(Landing.eventually, main, false);
export const happened = (main: State) => holding(Landing.sometimes, main, true);
/** What has to be able to happen, with a queue or without. */
export const mustHappen = (queue: boolean) => Object.keys(Landing.sometimes).filter((name) => !name.startsWith(queue ? "Without a queue" : "With a queue"));

export const judge = (events: ReadonlyArray<Event>) => {
  let main = Main.definition.initial;
  const broken = new Set<string>();
  for (const event of events) { main = after(main, event); for (const name of brokenNow(main)) broken.add(name); }
  for (const name of brokenAtRest(main)) broken.add(name);
  return { main, broken: [...broken], happened: happened(main) };
};
