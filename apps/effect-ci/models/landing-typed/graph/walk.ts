// XState's own graph traversal, on the machines and on the Alchemy model. Every shortest path is a test for the host.
import * as Aggregate from "@alchemy.run/domain/Aggregate";
import * as DateTime from "effect/DateTime";
import { fromTransition } from "xstate";
import { getShortestPaths } from "xstate/graph";
import { Deploy, FinishChecks, Main, PushToMain } from "../../../domain/landing-typed/landing.ts";
import type { Command, Start, Trouble } from "../contract.ts";
import { endOf, judge } from "../play.ts";
import { landing, oneChange, type Line, type Move } from "./machine.ts";

type State = typeof Main.definition.initial;
/** Every state somebody can get to, each with a shortest way there. */
const walk = <S, M extends { readonly type: string }>(next: (state: S, move: M) => S, initial: S, moves: ReadonlyArray<M>) =>
  getShortestPaths(fromTransition((state: S, move: M) => next(state, move), initial), {
    events: moves, serializeState: ({ context }) => JSON.stringify(context),
  }).map(({ state, steps }) => ({ state: state.context, moves: steps.map(({ event }) => event as M).filter(({ type }) => type !== "xstate.init") }));

export const walkMachine = (names: ReadonlyArray<string>) => walk(landing, [] as Line, [
  ...names.flatMap((change) => (["push", "pass", "fail", "deploy"] as const).map((type): Move => ({ type, change }))), { type: "restart" },
]);

/** The model's pure step. A deploy is there only for what landed: its policy sees to that. */
export const walkModel = (names: ReadonlyArray<string>) => walk((main: State, { command }: { readonly type: string; readonly command: Command | Deploy }): State => {
  if (command._tag === "Deploy" && !main.changes.some(({ name, landedOnTopOf, deploys }) => name === command.change && landedOnTopOf && !deploys)) return main;
  const next = Aggregate.predict(Main, main, command, { now: DateTime.makeUnsafe(0) });
  if (next._tag !== "Accepted") throw Error(next._tag);
  return next.state as State;
}, Main.definition.initial, names.flatMap((change) => [new PushToMain({ change }), new FinishChecks({ change, result: "passed" }), new FinishChecks({ change, result: "failed" }), new Deploy({ change })]
  .map((command) => ({ type: JSON.stringify(command), command }))));

export const walkOne = (afterRestart: "main moved" | "forgotten") => getShortestPaths(oneChange(afterRestart)).map(({ state, steps }) => ({
  state: String(state.value), moves: steps.map(({ event }) => event.type).filter((type) => type !== "xstate.init"),
  deadEnd: state.status !== "done" && !Object.keys(state.machine.states[String(state.value)]!.on).length,
}));

// ── The paths as tests ──────────────────────────────────────────────────────

const commandOf = (move: Move): Command[] =>
  move.type === "push" ? [new PushToMain({ change: move.change })]
    : move.type === "pass" || move.type === "fail" ? [new FinishChecks({ change: move.change, result: move.type === "pass" ? "passed" : "failed" })]
    : [];
/** Once nothing moves any more, whatever landed is deployed. */
const endOfLine = (line: Line) => line.map(({ name, is }) => `${name} ${is === "landed" || is === "deployed" ? "landed and is deployed" : is === "refused" ? "is refused" : "waits"}`).join(", ");

/** What to do, and how it should end: nothing else comes out of the machine. */
export const testsFrom = (names: ReadonlyArray<string>) => [...new Map(walkMachine(names).map(({ state, moves }) => {
  const commands = moves.flatMap(commandOf);
  return [JSON.stringify(commands), { commands, end: endOfLine(state) }] as const;
})).values()];

/** Each test, or each test again and again with trouble at another call of its last command. */
export const playTests = async (tests: ReturnType<typeof testsFrom>, start: Start, what?: Trouble["what"]) => {
  const wrong: string[] = [];
  let played = 0;
  for (const { commands, end } of tests) for (let atCall = 1; commands.length || !what; atCall++) {
    const implementation = start();
    for (const [at, command] of commands.entries()) await implementation.send(command, what && at === commands.length - 1 ? { atCall, what } : undefined);
    const [trouble] = implementation.wentWrong?.() ?? [];
    if (what && !trouble) break;
    played++;
    const { main } = judge(implementation.seen()), here = endOf(main);
    if (here !== end) wrong.push(`${commands.map((command) => Object.values(command).join(" ")).join(", ")}${trouble ? `; ${trouble}` : ""}: ${here}. The machine says: ${end}`);
    if (!what) break;
  }
  return { played, wrong };
};

/** The one path with a restart, on the host: right after main moved. The machine says how it ends, right or wrong. */
export const playRestart = async (afterRestart: "main moved" | "forgotten", start: Start) => {
  for (let atCall = 1; ; atCall++) {
    const implementation = start();
    await implementation.send(new PushToMain({ change: "login" }));
    await implementation.send(new FinishChecks({ change: "login", result: "passed" }), { atCall, what: "restart" });
    const [trouble] = implementation.wentWrong?.() ?? [];
    if (!trouble) throw Error("main never moved");
    if (!trouble.endsWith("storage.push")) continue;
    const { main, broken } = judge(implementation.seen());
    return { agrees: endOf(main) === `login landed${afterRestart === "forgotten" ? "" : " and is deployed"}`, broken };
  }
};
