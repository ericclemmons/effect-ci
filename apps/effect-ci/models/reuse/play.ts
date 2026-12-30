// Plays the scenes of ../../domain/reuse on any implementation, and random orders that it compares with the model.
import * as Arbitrary from "effect/Arbitrary";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { LandOnMain, PushToBranch, QueueInVain, RunByHand } from "../../domain/reuse/reuse.ts";
import type { Command, Event, Implementation, Scene } from "./contract.ts";
import * as model from "./model.ts";

interface Tagged { readonly _tag: string }
const value = (one: unknown): string => typeof one === "object" && one !== null ? fields(one) : String(one);
const fields = (what: object) => Object.entries(what).filter(([name, one]) => name !== "_tag" && one !== undefined).map(([name, one]) => `${name}: ${value(one)}`).join(", ");
/** For people: `LandOnMain app: v2`. */
export const say = (what: Tagged) => `${what._tag} ${fields(what)}`.trim();
/** Of these a scene says everything, of the check that ran only that it did, and of the rest nothing. */
const tells = (event: Tagged) => event._tag === "Ran" ? ["Ran"] : ["Committed", "RanForMain", "Pushed", "Ended"].includes(event._tag) ? [] : [say(event)];
export const told = (events: ReadonlyArray<Tagged>) => events.flatMap(tells).join("; ") || "nothing follows";
/** Where only the answer counts, not when the host found it. */
export const inShort = (told: string) => told.replaceAll("Reused inARun: true", "Reused");

/** Line by line. `[]`: just that followed, and nothing else. */
export const playScene = async <C extends Tagged, E extends Tagged>({ steps }: Scene<C>, implementation: Implementation<C, E>, as = (told: string) => told) => {
  const wrong: string[] = [];
  for (const [at, step] of steps.entries()) {
    if (step._tag !== "When") continue;
    const next = steps[at + 1], expected = as(told(next?._tag === "Then" ? next.events as ReadonlyArray<Tagged> : [])), seen = as(told(await implementation.send(step.command as C)));
    if (seen !== expected) wrong.push(`${say(step.command)}: ${seen}. The scene says: ${expected}`);
  }
  await implementation.settle?.();
  return wrong;
};

// ── Random orders of commands ───────────────────────────────────────────────

const pick = <A extends string>(...all: ReadonlyArray<A>) => Arbitrary.schema(Schema.Literals(all));
const command: Arbitrary.Arbitrary<Command> = Arbitrary.map(Arbitrary.all({
  what: pick("push", "push", "push", "land", "land", "land", "queue", "by hand"), by: pick("Ada", "Bob"), on: pick("main", "Ada's branch"),
  app: pick("v1", "v1", "v2", "v2", "v3"), readme: pick("", "new"), image: pick("", "", "", "another"), fails: pick("", "", "", "yes"),
}), ({ what, by, on, app, readme, image, fails }) => {
  const files = { app, ...(readme ? { readme } : {}), ...(image ? { image } : {}) } as const, how = fails ? { fails: true } as const : {};
  return what === "push" ? new PushToBranch({ by, ...files, ...how }) : what === "land" ? new LandOnMain({ ...files, ...how }) : what === "queue" ? new QueueInVain(files) : new RunByHand({ on, ...files, ...how });
});
const orders: Arbitrary.Arbitrary<ReadonlyArray<Command>> = Arbitrary.array(command, { maxLength: 10 });

/** Every order has to go as the model says, line by line. Undefined, or the shortest that doesn't. */
export const asTheModelDoes = async (start: (how: { readonly queue: boolean }) => Implementation<Command, Event>, { runs, queue, seed = 1 }: { readonly runs: number; readonly queue: boolean; readonly seed?: number }) => {
  const play = async (order: ReadonlyArray<Command>) => {
    const here = start({ queue }), there = model.passes({ queue }), lines: string[] = [];
    for (const command of order) {
      if (!queue && command._tag === "QueueInVain") continue;
      const inTheGap = there.inTheGap(command), [is, should] = [inShort(told(await here.send(command))), told(await there.send(command))];
      // From here on the two know different answers.
      if (inTheGap && is === "Ran" && should === "Reused") break;
      lines.push(`${say(command)} → ${is}`);
      if (is !== should) return { same: false, lines: [...lines, `the model says: ${should}`] };
    }
    return { same: true, lines };
  };
  const result = await Effect.runPromise(Arbitrary.checkEffect(orders, (order) => Effect.promise(async () => (await play(order)).same), { runs, seed, size: 10, concurrency: 8, maxShrinks: 300 }));
  return result._tag === "Falsified" ? (await play(result.shrunkInput)).lines : result._tag === "Passed" ? undefined : [String(result._tag)];
};
