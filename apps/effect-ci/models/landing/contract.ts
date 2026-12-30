// What an implementation fills in to be held to ../../domain/landing.
import type { Aggregate } from "@alchemy.run/domain";
import type { Main } from "../../domain/landing/landing.ts";
import type { Command, Scene } from "../../domain/landing/scenes.ts";

export type { Command, Scene };
export type Event = Aggregate.EventOf<typeof Main>;

/** What goes wrong on the way: that many calls to the outside later, it restarts right after it, the call fails, or only its answer gets lost. */
export interface Trouble { readonly atCall: number; readonly what: "restart" | "fails" | "answer lost"; readonly in: "queue" | "run" }

/** Any program that lands changes: the model, today's host, an older one, somebody else's. */
export interface Implementation {
  /** Do it, and come back once nothing moves any more. */
  readonly send: (command: Command) => Promise<void>;
  /** Everything somebody outside could see so far, oldest first. */
  readonly seen: () => ReadonlyArray<Event>;
  /** Whatever still runs ends. */
  readonly settle?: () => Promise<void>;
  /** What went wrong on the way, in words. */
  readonly wentWrong?: () => string | undefined;
}
/** A new, empty one. */
export type Start = (how: { readonly queue: boolean; readonly trouble?: Trouble }) => Implementation;
