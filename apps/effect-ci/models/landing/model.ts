// The model itself, run by Alchemy in memory.
import * as InMemory from "@alchemy.run/domain/InMemory";
import { Internals } from "@alchemy.run/domain/Model";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import { AskForAQueue, Deploy, DeployWhatLanded, Landing, Main } from "../../domain/landing/landing.ts";
import type { Event, Start } from "./contract.ts";

export const DeployWhatLandedLive = DeployWhatLanded.toLayer(Effect.gen(function* () {
  const main = yield* Main;
  return Effect.fn(function* () { yield* main.send(new Deploy()); });
}));

export const model: Start = ({ queue }) => {
  const platform = InMemory.make({ manual: true });
  let events: ReadonlyArray<Event> = [], asked = !queue;
  const runtime = ManagedRuntime.make(Landing.layer(DeployWhatLandedLive).pipe(Layer.provideMerge(platform.layer)));
  return {
    send: (command) => runtime.runPromise(Effect.gen(function* () {
      const main = yield* Main, { aggregates, kernel } = yield* Internals;
      if (!asked) { yield* main.send(new AskForAQueue()); asked = true; }
      yield* main.send(command);
      yield* platform.control.drain;
      // What its policies did too. Alchemy has no public way to read events back: its own Story reads them here.
      events = (yield* Effect.forEach(yield* aggregates.get("Main")!.events!("main"), ({ event }) => kernel.decodeEvent(event))) as ReadonlyArray<Event>;
    })),
    seen: () => events,
  };
};
