// What an implementation fills in, and what a scene is made of.
import type { Aggregate } from "@alchemy.run/domain";
import type { StepOf, WhenStep } from "@alchemy.run/domain/Story";
import type { Deploy, Main } from "../../domain/landing-typed/landing.ts";

export type Event = Aggregate.EventOf<typeof Main>;
/** What somebody outside can do. A deploy is not theirs to start. */
export type Command = Exclude<Aggregate.CommandOf<typeof Main>, Deploy>;

/** What goes wrong on the way: at that many more calls to the outside, it restarts right after it, the call fails, or only its answer gets lost. */
export interface Trouble { readonly atCall: number; readonly what: "restart" | "fails" | "answer lost" }

/** Any program that lands changes: the model, today's host, the old one, somebody else's. */
export interface Implementation {
  /** Do it, and come back once nothing moves any more. */
  readonly send: (command: Command, trouble?: Trouble) => Promise<void>;
  /** Everything somebody outside could see so far, oldest first. */
  readonly seen: () => ReadonlyArray<Event>;
  /** What went wrong on the way so far, in words. */
  readonly wentWrong?: () => ReadonlyArray<string>;
}
/** A new, empty one. */
export type Start = () => Implementation;

export type Step = WhenStep<Command> | StepOf<"Then">;
export interface Scene { readonly name: string; readonly steps: ReadonlyArray<Step> }
export const scene = (name: string, ...steps: ReadonlyArray<Step>): Scene => ({ name, steps });
