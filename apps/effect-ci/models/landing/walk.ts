// Alchemy's own verifier doesn't finish on this model (stopped after 10 minutes), so this walks it, in well under a second.
// The rules agree with each other: the model keeps them in every state that some changes can reach, whatever anybody does.
import * as Aggregate from "@alchemy.run/domain/Aggregate";
import * as DateTime from "effect/DateTime";
import { AskForAQueue, Deploy, FinishChecks, HostHearsOfIt, Main, PushAroundTheHost, PushToMain, SayYes, StopChecks } from "../../domain/landing/landing.ts";
import type { Command, Event } from "./contract.ts";
import { after, brokenAtRest, brokenNow, happened, mustHappen, type State } from "./judge.ts";
import { say } from "./play.ts";

const eventsOf = (main: State, command: Command | AskForAQueue | Deploy) => {
  const told = Aggregate.predict(Main, main, command, { now: DateTime.makeUnsafe(0) });
  if (told._tag !== "Accepted") throw Error(`${command._tag}: ${told._tag}`);
  return told.events as ReadonlyArray<Event>;
};
/** One command, and the deploys that follow from it, told twice as may happen. Every state on the way is held to the rules. */
const step = (from: State, command: Command | AskForAQueue, broken: (rule: string) => void): State => {
  let main = from;
  for (const next of [command, new Deploy(), new Deploy()]) {
    for (const event of eventsOf(main, next)) { main = after(main, event); brokenNow(main).forEach(broken); }
  }
  // While the host hasn't heard of a push around it, something still moves.
  if (!eventsOf(main, new HostHearsOfIt()).length) brokenAtRest(main).forEach(broken);
  return main;
};

export const everyState = (names: ReadonlyArray<string>) => {
  const others = (change: string) => [undefined, ...names.filter((name) => name !== change)];
  const commands: ReadonlyArray<Command> = [...names.flatMap((change) => [
    ...others(change).flatMap((onTopOf) => others(change).map((sameLineAs) => new PushToMain({ change, onTopOf, sameLineAs }))),
    new FinishChecks({ change, result: "passed" }), ...others(change).map((onlyWith) => new FinishChecks({ change, result: "failed", onlyWith })),
    new StopChecks({ change }), new SayYes({ change }), new PushAroundTheHost({ change }),
  ]), new HostHearsOfIt()];
  const wrong = new Map<string, string>();
  let states = 0;
  for (const queue of [true, false]) {
    const start = queue ? step(Main.definition.initial, new AskForAQueue(), () => {}) : Main.definition.initial, known = new Set([JSON.stringify(start)]), can = new Set<string>();
    let next: ReadonlyArray<{ readonly main: State; readonly story: ReadonlyArray<string> }> = [{ main: start, story: [] }];
    while (next.length) next = next.flatMap(({ main, story }) => {
      happened(main).forEach((name) => can.add(name));
      return commands.flatMap((command) => {
        const told = [...story, say(command)], then = step(main, command, (rule) => { if (!wrong.has(rule)) wrong.set(rule, told.join("; ")); }), key = JSON.stringify(then);
        return known.has(key) ? [] : (known.add(key), [{ main: then, story: told }]);
      });
    });
    states += known.size;
    for (const name of mustHappen(queue)) if (!can.has(name)) wrong.set(`It never happens: ${name}`, "");
  }
  return { states, wrong: [...wrong].map(([rule, story]) => `${rule}: ${story}`) };
};
