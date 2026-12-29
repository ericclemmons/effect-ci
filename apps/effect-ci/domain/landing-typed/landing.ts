// How a change gets onto main, as code: what somebody can do, what everybody can see, what follows, and the rules.
// A sketch beside ../landing, which stays in charge. Not in it: conflicts, pushes on top of each other or around the host, questions.
// #1388 (main without a queue) will change the first two rules: there, what lands need not have passed.
import * as Domain from "@alchemy.run/domain";
import * as Schema from "effect/Schema";

const Change = Schema.String;
const change = { change: Change };
/** What main is before anything lands. */
export const theStart = "the start";

// ── What everybody can see ──────────────────────────────────────────────────

export class Pushed extends Domain.Event("Pushed", change) {}
/** Checked together with everything ahead of it: on top of the change right before it. */
export class ChecksStarted extends Domain.Event("ChecksStarted", { change: Change, onTopOf: Change }) {}
export class ChecksPassed extends Domain.Event("ChecksPassed", change) {}
export class ChecksFailed extends Domain.Event("ChecksFailed", change) {}
/** Main has it now. */
export class Landed extends Domain.Event("Landed", change) {}
/** Whoever pushed it hears no. */
export class Refused extends Domain.Event("Refused", change) {}
/** Main's own run of it started, the one that deploys. */
export class Deployed extends Domain.Event("Deployed", change) {}

// ── What somebody can do ────────────────────────────────────────────────────

export class PushToMain extends Domain.Command("PushToMain", { input: change, events: [Pushed, ChecksStarted] }) {}
export class FinishChecks extends Domain.Command("FinishChecks", {
  input: { change: Change, result: Schema.Literals(["passed", "failed"]) },
  events: [ChecksPassed, ChecksFailed, Landed, Refused, ChecksStarted],
}) {}
/** Nobody does this one: it follows from landing. */
export class Deploy extends Domain.Command("Deploy", { input: change, events: [Deployed] }) {}

// ── What we know about each change ──────────────────────────────────────────

const Known = Schema.Struct({
  name: Change,
  checks: Schema.Literals(["not started", "running", "passed", "failed"]),
  checkedOnTopOf: Change,
  landedOnTopOf: Schema.NullOr(Change),
  refused: Schema.Boolean,
  answers: Schema.Int,
  deploys: Schema.Int,
});
type Known = typeof Known.Type;
/** `changes` in the order they were pushed, `landed` in the order they landed. */
const State = Schema.Struct({ changes: Schema.Array(Known), landed: Schema.Array(Change) });
type State = typeof State.Type;

const unknown = { checks: "not started", checkedOnTopOf: theStart, landedOnTopOf: null, refused: false, answers: 0, deploys: 0 } as const;
const about = (main: State, name: string, learn: (known: Known) => Partial<Known>): State => ({
  ...main,
  changes: main.changes.some((known) => known.name === name)
    ? main.changes.map((known) => (known.name === name ? { ...known, ...learn(known) } : known))
    : [...main.changes, { name, ...unknown, ...learn({ name, ...unknown }) }],
});
const lastOf = (main: State) => main.landed[main.landed.length - 1] ?? theStart;
const hasLanded = (change: Known) => change.landedOnTopOf !== null;
const waiting = (main: State) => main.changes.filter((known) => known.answers === 0);

// ── What follows from what ──────────────────────────────────────────────────

/** The first in line has its result: it lands, or whoever is behind it is checked again without it. */
const settle = (line: ReadonlyArray<Known>, onTopOf: string): Array<Landed | Refused | ChecksStarted> => {
  const [first, ...behind] = line;
  if (first?.checks === "passed") return [new Landed({ change: first.name }), ...settle(behind, first.name)];
  if (first?.checks === "failed")
    return [new Refused({ change: first.name }), ...behind.map(({ name }, at) => new ChecksStarted({ change: name, onTopOf: behind[at - 1]?.name ?? onTopOf }))];
  return [];
};

export class Main extends Domain.Aggregate("Main", {
  id: Schema.String,
  state: State,
  initial: { changes: [], landed: [] },
  commands: [PushToMain, FinishChecks, Deploy],
  keyOf: () => "main",
  decide: {
    PushToMain: (main, { change }) =>
      main.changes.some(({ name }) => name === change) ? []
        : [new Pushed({ change }), new ChecksStarted({ change, onTopOf: waiting(main).at(-1)?.name ?? lastOf(main) })],
    FinishChecks: (main, { change, result }) => {
      if (!waiting(main).some(({ name, checks }) => name === change && checks === "running")) return [];
      const line = waiting(main).map((known) => (known.name === change ? { ...known, checks: result } : known));
      return [result === "passed" ? new ChecksPassed({ change }) : new ChecksFailed({ change }), ...settle(line, lastOf(main))];
    },
    Deploy: (_, { change }) => [new Deployed({ change })],
  },
  evolve: {
    Pushed: (main, { change }) => about(main, change, () => ({})),
    ChecksStarted: (main, { change, onTopOf }) => about(main, change, () => ({ checks: "running", checkedOnTopOf: onTopOf })),
    ChecksPassed: (main, { change }) => about(main, change, () => ({ checks: "passed" })),
    ChecksFailed: (main, { change }) => about(main, change, () => ({ checks: "failed" })),
    Landed: (main, { change }) => ({
      ...about(main, change, ({ answers }) => ({ landedOnTopOf: lastOf(main), answers: answers + 1 })),
      landed: [...main.landed, change],
    }),
    Refused: (main, { change }) => about(main, change, ({ answers }) => ({ refused: true, answers: answers + 1 })),
    Deployed: (main, { change }) => about(main, change, ({ deploys }) => ({ deploys: deploys + 1 })),
  },

  // The rules: after every single event.
  invariants: {
    "Nothing lands unless its checks passed": (main) =>
      main.changes.filter(hasLanded).every((change) => change.checks === "passed"),
    "What lands was checked on top of exactly what main was": (main) =>
      main.changes.filter(hasLanded).every((change) => change.checkedOnTopOf === change.landedOnTopOf),
    "Every push gets one answer, not two": (main) =>
      main.changes.every((change) => change.answers <= 1),
    "Only what landed deploys, and only once": (main) =>
      main.changes.filter((change) => change.deploys > 0).every((change) => hasLanded(change) && change.deploys === 1),
    "Changes land in the order they were pushed": (main) =>
      main.changes.filter(hasLanded).every((change, at) => change.name === main.landed[at]),
  },
}) {}

/** Whatever lands gets deployed. */
export class DeployWhatLanded extends Domain.Policy("DeployWhatLanded", { from: Main, on: [Landed] }) {}

export class Landing extends Domain.Model("Landing", {
  aggregates: [Main],
  policies: [DeployWhatLanded],

  // The rules once nothing moves any more.
  eventually: {
    "What landed is deployed": ({ Main }) =>
      Main.every(({ state }) => state.changes.filter(hasLanded).every((change) => change.deploys > 0)),
    "Nobody waits for nothing": ({ Main }) =>
      Main.every(({ state }) => waiting(state).length === 0 || waiting(state)[0]?.checks === "running"),
  },
  // What must be able to happen: code that refuses everything would keep every rule above.
  sometimes: {
    "A change lands": ({ Main }) => Main.some(({ state }) => state.landed.length > 0),
    "A change is refused": ({ Main }) => Main.some(({ state }) => state.changes.some((change) => change.refused)),
  },
}) {}
