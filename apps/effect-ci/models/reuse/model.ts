// The model itself: what ../../domain/reuse/reuse.ts says follows.
import * as Aggregate from "@alchemy.run/domain/Aggregate";
import * as DateTime from "effect/DateTime";
import { AtWork, Passes } from "../../domain/reuse/reuse.ts";
import type { Command, CommandAtWork, Event, EventAtWork, Implementation } from "./contract.ts";

const at = { now: DateTime.makeUnsafe(0) };
const eventsOf = <Event>(told: { readonly _tag: string; readonly events?: ReadonlyArray<unknown> }) => {
  if (told._tag !== "Accepted") throw Error(told._tag);
  return told.events as ReadonlyArray<Event>;
};

/** The gap that reuse.ts names. Without a queue, and only after a failure: the host may run what already passed on main. */
type WithGap = Implementation<Command, Event> & { readonly inTheGap: (command: Command) => boolean };
export const passes = ({ queue }: { readonly queue: boolean }): WithGap => {
  let known: typeof Passes.definition.initial = { ...Passes.definition.initial, queue };
  return { inTheGap: ({ app, image }) => !queue && known.answers.filter((one) => one.app === app && one.image === image && one.counts === "for everybody").at(-1)?.passed === false, send: async (command) => {
    const events = eventsOf<Event>(Aggregate.predict(Passes, known, command, at));
    for (const event of events) known = (Passes.definition.evolve[event._tag] as (before: typeof known, event: Event) => typeof known)(known, event);
    return events;
  } };
};

export const atWork = ({ firstTime = false }: { readonly firstTime?: boolean | undefined }): Implementation<CommandAtWork, EventAtWork> => {
  let work: typeof AtWork.definition.initial = { ...AtWork.definition.initial, firstTime };
  return { send: async (command) => {
    const events = eventsOf<EventAtWork>(Aggregate.predict(AtWork, work, command, at));
    for (const event of events) work = (AtWork.definition.evolve[event._tag] as (before: typeof work, event: EventAtWork) => typeof work)(work, event);
    return events;
  } };
};
