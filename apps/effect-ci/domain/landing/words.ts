// How a change gets onto main: the words. What can happen, as anybody outside the host can see it, and what it tells us.
import * as Domain from "@alchemy.run/domain";
import * as Schema from "effect/Schema";

/** A commit goes by what it is: `C on B on A`. */
const Commit = Schema.String;
/** Where main is before anything landed. What main was when the host took over counts as landed. */
export const nothing = "nothing";
/** What came of checking it. Somebody who stops the checks says no. */
export const Result = Schema.Literals(["it passed", "it did not pass", "it conflicts with main"]);
export const Answer = Schema.Literals(["it landed", "it did not pass", "it conflicts with main"]);

// ── What can happen ─────────────────────────────────────────────────────────
// One landing is three of these: main moved, the candidate landed, the change came to main. So a rule can tell when one is missing.

/** The host got it, for main: the first, the second, … */
export class Pushed extends Domain.Event("Pushed", { nth: Schema.Finite }) {}
/** Main has it now. "another push": one that was built on top of it, or that had the very same change. */
export class CameToMain extends Domain.Event("CameToMain", { nth: Schema.Finite, by: Schema.Literals(["its own push", "another push"]) }) {}
/** Main had it, and has lost it. (A revert is a change of its own.) */
export class LeftMain extends Domain.Event("LeftMain", {}) {}
/** Its author hears the end: about which candidate, and on top of which commit that one was. */
export class Heard extends Domain.Event("Heard", { answer: Answer, about: Commit, onTopOf: Commit }) {}

/** Git put the change on top of a commit, or could not, and this is what came of it so far. */
export class Checked extends Domain.Event("Checked", { change: Schema.String, onto: Commit, found: Schema.Literals(["its checks still run", ...Result.literals]) }) {}
/** The host moved main to it. */
export class Landed extends Domain.Event("Landed", { mainWas: Commit }) {}
export class Shipped extends Domain.Event("Shipped", {}) {}
export class MainMoved extends Domain.Event("MainMoved", { to: Commit }) {}

// ── What it tells us ────────────────────────────────────────────────────────

export const ChangeState = Schema.Struct({ pushedAs: Schema.Finite, landedAs: Schema.Finite, by: Schema.Literals(["nobody", "its own push", "another push"]), timesOnMain: Schema.Finite,
  answers: Schema.Finite, heard: Schema.Literals(["nothing yet", ...Answer.literals]), about: Commit, onTopOf: Commit });
export const changeAfter = {
  Pushed: (change: typeof ChangeState.Type, { nth }: Pushed) => ({ ...change, pushedAs: nth }),
  CameToMain: (change: typeof ChangeState.Type, { nth, by }: CameToMain) => ({ ...change, landedAs: nth, by, timesOnMain: change.timesOnMain + 1 }),
  LeftMain: (change: typeof ChangeState.Type) => ({ ...change, timesOnMain: change.timesOnMain - 1 }),
  Heard: (change: typeof ChangeState.Type, { answer, about, onTopOf }: Heard) => ({ ...change, answers: change.answers + 1, heard: answer, about, onTopOf }),
};

export const CandidateState = Schema.Struct({ change: Schema.String, onto: Commit, found: Schema.Literals(["nothing yet", "its checks still run", ...Result.literals]), landed: Schema.Boolean, mainWas: Commit, timesShipped: Schema.Finite });
export const candidateAfter = {
  Checked: (candidate: typeof CandidateState.Type, { change, onto, found }: Checked) => ({ ...candidate, change, onto, found }),
  Landed: (candidate: typeof CandidateState.Type, { mainWas }: Landed) => ({ ...candidate, landed: true, mainWas }),
  Shipped: (candidate: typeof CandidateState.Type) => ({ ...candidate, timesShipped: candidate.timesShipped + 1 }),
};

export const MainState = Schema.Struct({ at: Commit });
export const mainAfter = { MainMoved: (_: typeof MainState.Type, { to }: MainMoved) => ({ at: to }) };

// ── What the rules call it ──────────────────────────────────────────────────

/** When this is so, that must be so too. */
export const when = (this_: boolean, that: boolean) => !this_ || that;
export const sameCommit = (commit: string, candidate: { readonly id: string }) => commit !== nothing && commit === candidate.id;
/** What its author heard is about that candidate. */
export const heardAbout = (change: { readonly heard: string; readonly about: string }, candidate: { readonly id: string }) => change.heard !== "nothing yet" && change.about === candidate.id;
export const refused = (change: { readonly heard: string }) => change.heard === "it did not pass" || change.heard === "it conflicts with main";
export const landed = (change: { readonly by: string }) => change.by === "its own push";
export const whatBecameOf = (candidate: { readonly landed: boolean; readonly found: string }) => candidate.landed ? "it landed" : candidate.found;
/** Its own checks still run, or those of somebody who came before. */
export const waitsForChecks = (change: Change, { changes, candidates }: Everything) =>
  candidates.some((candidate) => candidate.found === "its checks still run" && changes.some((ahead) => ahead.id === candidate.change && ahead.pushedAs <= change.pushedAs));

export type Change = { readonly id: string } & typeof ChangeState.Type;
export type Candidate = { readonly id: string } & typeof CandidateState.Type;
export type Everything = { readonly changes: ReadonlyArray<Change>; readonly candidates: ReadonlyArray<Candidate> };
/** What the rules about several things at once may speak of. */
export type Together = { readonly main: { readonly id: string } & typeof MainState.Type; readonly change: Change; readonly candidate: Candidate; readonly below: Candidate; readonly first: Change; readonly later: Change };
export type RulesAbout<Thing> = Readonly<Record<string, (thing: Thing) => boolean>>;
