// Who must say yes, and to exactly what, as code: what somebody can do, what everybody can see, what follows, and the rules. People own this
// folder. Agents own the host, and may do there what they like as long as it keeps to this. To change what the host does, change it here first.
//
//   a push         one commit that lands on main. Its last step ships the app, and its steps ask questions before that
//   a question     waits 7 days for a yes or a no
//   the preview    goes online before the first question, and its step says how to take it down again
//   the machine    runs the step that asks. It is kept for a moment, for a quick yes, and then saved
//
// Not in here: who may answer (src/run-answer-runtime.test.ts), how a question reaches people and what it looks like, two deploys
// that ask at the same time, a host that is updated while it waits, and questions that npm's own 2FA answers.
import * as Domain from "@alchemy.run/domain";
import * as Schema from "effect/Schema";

const Asks = Schema.Array(Schema.Struct({ step: Schema.String, question: Schema.String }));
const What = Schema.Literals(["the preview", "the app"]);
const Says = Schema.Literals(["yes", "no", "something unclear"]);
const Time = Schema.Literals(["an hour", "7 days"]);
/** After that many lost machines a step doesn't ask again. */
const givesUpAfter = 3;

// ── What everybody can see ──────────────────────────────────────────────────

export class Asked extends Domain.Event("Asked", { question: Schema.String }) {}
export class WentOnline extends Domain.Event("WentOnline", { what: What }) {}
export class TakenDown extends Domain.Event("TakenDown", { what: What }) {}
export class TurnedGreen extends Domain.Event("TurnedGreen", {}) {}
export class TurnedRed extends Domain.Event("TurnedRed", {}) {}

/** What somebody did. A scene needn't repeat it. */
export class CommitLanded extends Domain.Event("CommitLanded", { asks: Asks, preview: Schema.Boolean }) {}
export class Answered extends Domain.Event("Answered", { says: Says }) {}
export class TimePassed extends Domain.Event("TimePassed", { time: Time }) {}
export class MachineLost extends Domain.Event("MachineLost", {}) {}
export class NewerCommitLanded extends Domain.Event("NewerCommitLanded", {}) {}

// ── What somebody can do ────────────────────────────────────────────────────

const Follows = [Asked, WentOnline, TakenDown, TurnedGreen, TurnedRed] as const;

/** `asks`: which step asks what, in this order. `preview`: it puts one online before it asks anything. */
export class LandCommit extends Domain.Command("LandCommit", { input: { asks: Asks, preview: Schema.optional(Schema.Literal(true)) }, events: [CommitLanded, ...Follows] }) {}
/** The question that is open. "something unclear": they answer "maybe". */
export class Answer extends Domain.Command("Answer", { input: { says: Says }, events: [Answered, ...Follows] }) {}
/** Nobody answers meanwhile. A lost machine is noticed at once, and whoever is asked again doesn't answer either. */
export class LetTimePass extends Domain.Command("LetTimePass", { input: { time: Time }, events: [TimePassed, ...Follows] }) {}
/** The one that asked, with everything it had done. The host notices once somebody answers, or once it wants to save it. */
export class LoseTheMachine extends Domain.Command("LoseTheMachine", { events: [MachineLost] }) {}
export class LandANewerCommit extends Domain.Command("LandANewerCommit", { events: [NewerCommitLanded] }) {}

// ── What we know ────────────────────────────────────────────────────────────

const State = Schema.Struct({
  asks: Asks, preview: Schema.Literals(["none", "online", "taken down"]),
  /** How many questions have their yes. One to a lost machine is none. */
  yeses: Schema.Int, refused: Schema.Boolean,
  /** Once it is saved, losing it costs nothing. */
  machine: Schema.Literals(["kept", "lost", "saved"]), timesLost: Schema.Int,
  newerLanded: Schema.Boolean, takenDownTooLate: Schema.Boolean, timesOnline: Schema.Int, ended: Schema.Literals(["not yet", "green", "red"]),
});
type State = typeof State.Type;
const saved = (push: State): State => (push.machine === "lost" ? push : { ...push, machine: "saved" });

const after = {
  CommitLanded: (push: State, { asks }: CommitLanded): State => ({ ...push, asks }),
  Asked: (push: State): State => (push.machine === "lost" ? { ...push, machine: "kept" } : push),
  Answered: (push: State, { says }: Answered): State =>
    says === "no" ? { ...push, refused: true } : saved(says === "yes" && push.machine !== "lost" ? { ...push, yeses: push.yeses + 1 } : push),
  TimePassed: (push: State): State => saved(push),
  MachineLost: (push: State): State => (push.machine === "kept" ? { ...push, machine: "lost", timesLost: push.timesLost + 1 } : push),
  NewerCommitLanded: (push: State): State => ({ ...push, newerLanded: true }),
  WentOnline: (push: State, { what }: WentOnline): State =>
    what === "the app" ? { ...push, timesOnline: push.timesOnline + 1 } : saved({ ...push, preview: "online" }),
  TakenDown: (push: State): State => ({ ...push, preview: "taken down", takenDownTooLate: push.newerLanded }),
  TurnedGreen: (push: State): State => ({ ...push, ended: "green" }),
  TurnedRed: (push: State): State => ({ ...push, ended: "red" }),
};

// ── What follows from what ──────────────────────────────────────────────────

type Follows = InstanceType<(typeof Follows)[number]>;
const waits = ({ asks, ended }: State) => asks.length > 0 && ended === "not yet";
/** The next question, or the app once each has its yes. */
const goOn = ({ asks }: State, yeses: number): ReadonlyArray<Follows> => {
  const next = asks[yeses];
  return next ? [new Asked({ question: next.question })] : [new WentOnline({ what: "the app" }), new TurnedGreen()];
};
const shipNothing = ({ preview, newerLanded }: State): ReadonlyArray<Follows> =>
  // What is online after a newer commit landed may be that one's.
  [...(preview === "online" && !newerLanded ? [new TakenDown({ what: "the preview" })] : []), new TurnedRed()];
/** Its machine is lost: whatever comes counts for nothing, and somebody is asked again. */
const startOver = (push: State): ReadonlyArray<Follows> => (push.timesLost < givesUpAfter ? goOn(push, push.yeses) : shipNothing(push));

export class Push extends Domain.Aggregate("Push", {
  id: Schema.String,
  state: State,
  initial: { asks: [], preview: "none", yeses: 0, refused: false, machine: "kept", timesLost: 0, newerLanded: false, takenDownTooLate: false, timesOnline: 0, ended: "not yet" },
  commands: [LandCommit, Answer, LetTimePass, LoseTheMachine, LandANewerCommit],
  keyOf: () => "push",
  decide: {
    LandCommit: (push, { asks, preview = false }) =>
      push.asks.length || !asks.length ? [] : [new CommitLanded({ asks, preview }), ...(preview ? [new WentOnline({ what: "the preview" })] : []), ...goOn({ ...push, asks }, 0)],
    Answer: (push, { says }) => {
      if (!waits(push)) return [];
      const lost = push.machine === "lost";
      return [new Answered({ says }), ...(says === "no" ? shipNothing(push) : lost ? startOver(push) : says === "yes" ? goOn(push, push.yeses + 1) : [])];
    },
    LetTimePass: (push, { time }) => {
      if (!waits(push)) return [];
      const again = push.machine === "lost" ? startOver(push) : [], gaveUp = again.some(({ _tag }) => _tag === "TurnedRed");
      return [...again, new TimePassed({ time }), ...(time === "7 days" && !gaveUp ? shipNothing(push) : [])];
    },
    LoseTheMachine: (push) => (waits(push) ? [new MachineLost()] : []),
    LandANewerCommit: (push) => (waits(push) ? [new NewerCommitLanded()] : []),
  },
  evolve: after,

  // ── The rules, after every single event ───────────────────────────────────
  invariants: {
    "The app goes online only once every question has its own yes": ({ asks, yeses, timesOnline }) => timesOnline === 0 || yeses === asks.length,
    "The app never goes online after a no": ({ refused, timesOnline }) => !refused || timesOnline === 0,
    "The app goes online once, and only then it is green": ({ timesOnline, ended }) => timesOnline <= 1 && (ended === "not yet" || timesOnline === (ended === "green" ? 1 : 0)),
    "Nothing is taken down once a newer commit landed": ({ takenDownTooLate }) => !takenDownTooLate,
  },
}) {}
