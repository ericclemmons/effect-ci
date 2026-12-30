// What an implementation fills in to be held to the scenes of ../../domain/reuse.
import type { Aggregate } from "@alchemy.run/domain";
import type { AtWork, Passes } from "../../domain/reuse/reuse.ts";
import type { Scene } from "../../domain/reuse/scenes.ts";

export type { Scene };
export type Command = Aggregate.CommandOf<typeof Passes>;
export type Event = Aggregate.EventOf<typeof Passes>;
export type CommandAtWork = Aggregate.CommandOf<typeof AtWork>;
export type EventAtWork = Aggregate.EventOf<typeof AtWork>;

/** The model, or today's host. */
export interface Implementation<Command, Event> {
  /** Do it, and tell what everybody can see of it once nothing moves any more. */
  readonly send: (command: Command) => Promise<ReadonlyArray<Event>>;
  /** Whatever still runs ends. */
  readonly settle?: () => Promise<void>;
}
