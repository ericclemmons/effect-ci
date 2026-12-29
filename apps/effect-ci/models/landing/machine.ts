// The simplest machine that keeps the rules: one change at a time, in the order they came. Agents own this file.
// It has a queue. Without one there is nothing to decide but whether a change fits: only orders.ts and scenes.ts play that, on the host's code.
// The host's own code is cleverer: it checks eight at once, each on top of the ones ahead. orders.ts holds it to the same rules.
import * as Domain from "@alchemy.run/domain";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Rules from "../../domain/landing/rules.ts";
import * as Words from "../../domain/landing/words.ts";
import { CameToMain, Checked, Heard, Landed, LeftMain, MainMoved, nothing, Pushed, Shipped } from "../../domain/landing/words.ts";

const Id = Schema.String;
export class GotInLine extends Domain.Event("GotInLine", { change: Id }) {}
/** Main is at `main` now: whoever is next may go. */
export class LeftTheLine extends Domain.Event("LeftTheLine", { main: Id, landed: Schema.Finite }) {}
export class NextUp extends Domain.Event("NextUp", { change: Id, onto: Id }) {}

export class PushIt extends Domain.Command("PushIt", { input: { branch: Id, change: Id }, events: [Pushed, GotInLine] }) {}
/** Git and the checks are done with a change on top of a commit. */
export class EndChecks extends Domain.Command("EndChecks", { input: { branch: Id, change: Id, commit: Id, found: Words.Result },
  events: [Checked, MainMoved, Landed, CameToMain, Heard, LeftTheLine] }) {}
export class AskNext extends Domain.Command("AskNext", { input: { branch: Id }, events: [NextUp] }) {}
export class StartChecks extends Domain.Command("StartChecks", { input: { commit: Id, change: Id, onto: Id }, events: [Checked] }) {}
export class Ship extends Domain.Command("Ship", { input: { commit: Id }, events: [Shipped] }) {}

export class Change extends Domain.Aggregate("Change", {
  id: Id, state: Words.ChangeState, initial: { pushedAs: 0, landedAs: 0, by: "nobody" as const, timesOnMain: 0, answers: 0, heard: "nothing yet" as const, about: nothing, onTopOf: nothing },
  events: [Pushed, CameToMain, LeftMain, Heard], evolve: Words.changeAfter, invariants: {
    "Whoever hears that it landed has it on main": (state) => Rules.change["Whoever hears that it landed has it on main"](state as never),
    "No change is on main twice": (state) => Rules.change["No change is on main twice"](state as never),
    "What was refused gets onto main only inside another push": (state) => Rules.change["What was refused gets onto main only inside another push"](state as never),
    "Nobody hears two answers about one change": (state) => Rules.change["Nobody hears two answers about one change"](state as never),
  },
}) {}

export class Candidate extends Domain.Aggregate("Candidate", {
  id: Id, state: Words.CandidateState, initial: { change: "", onto: nothing, found: "nothing yet" as const, landed: false, mainWas: nothing, timesShipped: 0 },
  commands: [StartChecks, Ship], keyOf: (command) => command.commit, events: [Landed],
  decide: {
    StartChecks: (candidate, { change, onto }) => (candidate.found === "nothing yet" && !candidate.landed ? [new Checked({ change, onto, found: "its checks still run" })] : []),
    Ship: (candidate) => (candidate.landed && candidate.timesShipped === 0 ? [new Shipped()] : []),
  },
  evolve: Words.candidateAfter, invariants: {
    "What lands is on top of exactly what main was": (state) => Rules.candidate["What lands is on top of exactly what main was"](state as never),
    "Only what passed ships": (state) => Rules.candidate["Only what passed ships"](state as never),
    "What lands has passed, on top of exactly what main was": (state) => Rules.withAQueue["What lands has passed, on top of exactly what main was"]({ candidate: state } as never),
    "Only what landed ships, and only once": (state) => Rules.candidate["Only what landed ships, and only once"](state as never),
  },
}) {}

export class Main extends Domain.Aggregate("Main", { id: Id, state: Words.MainState, initial: { at: nothing }, events: [MainMoved], evolve: Words.mainAfter }) {}

/** Who waits, and whose turn it is. */
export class Line extends Domain.Aggregate("Line", {
  id: Id, state: Schema.Struct({ came: Schema.Finite, landed: Schema.Finite, turn: Id, waiting: Schema.Array(Id), main: Id }), initial: { came: 0, landed: 0, turn: "", waiting: [], main: nothing },
  commands: [AskNext], keyOf: (command) => command.branch, events: [GotInLine, LeftTheLine],
  decide: { AskNext: (line) => (line.turn === "" && line.waiting.length > 0 ? [new NextUp({ change: line.waiting[0]!, onto: line.main })] : []) },
  evolve: {
    GotInLine: (line, { change }) => ({ ...line, waiting: [...line.waiting, change], came: line.came + 1 }),
    NextUp: (line, { change }) => ({ ...line, turn: change, waiting: line.waiting.slice(1) }),
    LeftTheLine: (line, { main, landed }) => ({ ...line, turn: "", main, landed }),
  },
}) {}

export class Pushing extends Domain.Decision(PushIt, {
  reads: { line: Line, change: Change }, keyOf: (command) => ({ line: command.branch, change: command.change }),
  decide: ({ line, change }) => (change.state.pushedAs > 0 ? [] : [change.record(new Pushed({ nth: line.state.came + 1 })), line.record(new GotInLine({ change: change.id }))]),
}) {}

/** The only way main moves: the one whose turn it is lands, or is refused. */
export class Deciding extends Domain.Decision(EndChecks, {
  reads: { main: Main, line: Line, candidate: Candidate, change: Change }, keyOf: (command) => ({ main: command.branch, line: command.branch, candidate: command.commit, change: command.change }),
  decide: ({ main, line, candidate, change }, { found }) => {
    const itsTurn = line.state.turn === change.id && change.state.heard === "nothing yet" && change.state.answers === 0 && change.state.by === "nobody" && change.state.timesOnMain === 0;
    if (!itsTurn || candidate.state.found !== "its checks still run" || candidate.state.change !== change.id || candidate.state.onto !== main.state.at) return [];
    if (found !== "it passed") return [
      candidate.record(new Checked({ change: change.id, onto: main.state.at, found })),
      change.record(new Heard({ answer: found, about: candidate.id, onTopOf: main.state.at })), line.record(new LeftTheLine({ main: main.state.at, landed: line.state.landed }))];
    return [
      candidate.record(new Checked({ change: change.id, onto: main.state.at, found })), candidate.record(new Landed({ mainWas: main.state.at })),
      main.record(new MainMoved({ to: candidate.id })), change.record(new CameToMain({ nth: line.state.landed + 1, by: "its own push" })),
      change.record(new Heard({ answer: "it landed", about: candidate.id, onTopOf: main.state.at })), line.record(new LeftTheLine({ main: candidate.id, landed: line.state.landed + 1 }))];
  },
}) {}

// What always follows.
export class SomebodysTurn extends Domain.Policy("SomebodysTurn", { from: Line, on: [GotInLine, LeftTheLine] }) {}
export const SomebodysTurnLive = SomebodysTurn.toLayer(Effect.gen(function* () {
  const lines = yield* Line;
  return Effect.fn(function* ({ source }) { yield* lines.send(new AskNext({ branch: source.id })); });
}));
export class CheckTheNext extends Domain.Policy("CheckTheNext", { from: Line, on: [NextUp] }) {}
export const CheckTheNextLive = CheckTheNext.toLayer(Effect.gen(function* () {
  const candidates = yield* Candidate;
  return Effect.fn(function* ({ event: { change, onto } }) { yield* candidates.send(new StartChecks({ commit: `${change} on ${onto}`, change, onto })); });
}));
export class ShipWhatLanded extends Domain.Policy("ShipWhatLanded", { from: Candidate, on: [Landed] }) {}
export const ShipWhatLandedLive = ShipWhatLanded.toLayer(Effect.gen(function* () {
  const candidates = yield* Candidate;
  return Effect.fn(function* ({ source }) { yield* candidates.send(new Ship({ commit: source.id })); });
}));

/** The rules speak of a thing by its own name: `candidate.landed`, and `candidate.id`. */
const plain = <State extends object>({ id, state }: { readonly id: string; readonly state: State }) => ({ ...state, id });
const all = (everything: { readonly Change: ReadonlyArray<{ readonly id: string; readonly state: typeof Words.ChangeState.Type }>; readonly Candidate: ReadonlyArray<{ readonly id: string; readonly state: typeof Words.CandidateState.Type }> }) =>
  ({ changes: everything.Change.map(plain), candidates: everything.Candidate.map(plain) });

export class Model extends Domain.Model("Model", {
  aggregates: [Change, Candidate, Main, Line], decisions: [Pushing, Deciding], policies: [SomebodysTurn, CheckTheNext, ShipWhatLanded],
  relations: {
    "Main is only ever at a commit that passed": Domain.Relation({ over: { main: Main, candidate: Candidate }, holds: ({ main, candidate }) => Rules.withAQueue["Main is only ever at a commit that passed"]({ main: plain(main), candidate: plain(candidate) } as never) }),
    "People hear what really became of it": Domain.Relation({ over: { change: Change, candidate: Candidate }, holds: ({ change, candidate }) => Rules.together["People hear what really became of it"]({ change: plain(change), candidate: plain(candidate) } as never) }),
    "Whoever is refused hears about their own change": Domain.Relation({ over: { change: Change, candidate: Candidate }, holds: ({ change, candidate }) => Rules.together["Whoever is refused hears about their own change"]({ change: plain(change), candidate: plain(candidate) } as never) }),
    "Nobody is refused because of a change that did not land": Domain.Relation({ over: { change: Change, below: Candidate }, holds: ({ change, below }) => Rules.together["Nobody is refused because of a change that did not land"]({ change: plain(change), below: plain(below) } as never) }),
    "Changes land in the order they came": Domain.Relation({ over: { first: Change, later: Change }, holds: ({ first, later }) => Rules.together["Changes land in the order they came"]({ first: plain(first), later: plain(later) } as never) }),
  },
  eventually: {
    "What landed and passed has shipped": (everything) => Rules.inTheEnd["What landed and passed has shipped"](all(everything as never)),
    "Whoever pushed has heard, unless they wait for checks that still run": (everything) => Rules.inTheEnd["Whoever pushed has heard, unless they wait for checks that still run"](all(everything as never)),
  },
  sometimes: {
    "A change lands": (everything) => Rules.canHappen["A change lands"](all(everything as never)),
    "With a queue, a change is refused because it did not pass": (everything) => Rules.canHappen["With a queue, a change is refused because it did not pass"](all(everything as never)),
    "A change is refused because it conflicts with main": (everything) => Rules.canHappen["A change is refused because it conflicts with main"](all(everything as never)),
  },
}) {}
export class ModelApi extends Domain.Api("ModelApi", { model: Model, commands: ["PushIt", "EndChecks"], views: [], streams: [], queries: [] }) {}
