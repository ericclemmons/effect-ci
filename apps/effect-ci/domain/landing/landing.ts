// How a change gets onto main, as code: what somebody can do, what everybody can see, what follows, and the rules. People own this folder.
// Agents own the host, and may do there what they like as long as it keeps to this. To change what the host does, change it here first.
//
//   a change    what somebody pushes to main, by its name
//   a commit    what main is, or would be: "search on login on the start"
//   a queue     main's ci.ts may ask for one (CI.mergeQueue): then a change is checked before it lands, and otherwise right after
//   deployed    main's own run of it gets to its deploy, or an earlier run deployed the very same files already
//
// Not in here: how fast it goes, the texts people read, spending limits, whether a deploy succeeds.
// Known limit: somebody may push to main around the host, straight to where Git keeps it. The host takes that back and checks it first. Until
// it does, main is at something nobody checked, and somebody else may hear too early that main has their change. `!main.around` marks those rules.
import * as Domain from "@alchemy.run/domain";
import * as Schema from "effect/Schema";

const Name = Schema.String, Commit = Schema.String;
/** What main is before anything lands. */
export const theStart = "the start";
const changeOf = (commit: string) => commit.split(" on ", 1)[0]!;
const under = (commit: string) => commit.split(" on ").slice(1).join(" on ");
const has = (commit: string, change: string) => commit.split(" on ").includes(change);

// ── What everybody can see ──────────────────────────────────────────────────
// A field with `optional` is what a scene needn't say. An implementation always does.

export class AskedForAQueue extends Domain.Event("AskedForAQueue", {}) {}
/** The host got it, for main. */
export class Pushed extends Domain.Event("Pushed", { change: Name, onTopOf: Schema.optional(Name), sameLineAs: Schema.optional(Name) }) {}
/** Main has it, and the host doesn't know yet. */
export class PushedAround extends Domain.Event("PushedAround", { change: Name }) {}

export class ChecksStarted extends Domain.Event("ChecksStarted", { commit: Commit }) {}
export class ChecksPassed extends Domain.Event("ChecksPassed", { commit: Commit }) {}
export class ChecksFailed extends Domain.Event("ChecksFailed", { commit: Commit }) {}
/** Git can't put the change on top of what is under it. */
export class Conflicted extends Domain.Event("Conflicted", { commit: Commit }) {}

/** The host put it on main. `mainWas`: what main was, right under what this commit brings. */
export class Landed extends Domain.Event("Landed", { change: Name, commit: Schema.optional(Commit), mainWas: Schema.optional(Commit) }) {}
export class MainMoved extends Domain.Event("MainMoved", { to: Commit }) {}
/** Main has the change now. "another push": one built on top of it, or one with the very same change. */
export class CameToMain extends Domain.Event("CameToMain", { change: Name, by: Schema.Literals(["its own push", "another push"]) }) {}
/** Main had it, and has lost it. (A revert is a change of its own.) */
export class LeftMain extends Domain.Event("LeftMain", { change: Name }) {}

/** Whoever pushed it hears no: about which commit, and what that one was checked on. */
export class Refused extends Domain.Event("Refused", {
  change: Name, why: Schema.Literals(["its checks failed", "it conflicts with main"]), about: Schema.optional(Commit), onTopOf: Schema.optional(Commit),
}) {}
export class HeardItLanded extends Domain.Event("HeardItLanded", { change: Name, about: Schema.optional(Commit), onTopOf: Schema.optional(Commit) }) {}
export class Deployed extends Domain.Event("Deployed", { commit: Commit }) {}

// ── What somebody can do ────────────────────────────────────────────────────

const Follows = [ChecksStarted, Conflicted, Landed, MainMoved, CameToMain, Refused, HeardItLanded] as const;

/** Main's ci.ts asks for one, before anybody pushes. */
export class AskForAQueue extends Domain.Command("AskForAQueue", { events: [AskedForAQueue] }) {}
/** Everybody starts from main as it was at the start, or from another change, with everything in it. Both at once is a fix. */
export class PushToMain extends Domain.Command("PushToMain", {
  input: { change: Name, onTopOf: Schema.optional(Name), sameLineAs: Schema.optional(Name) },
  events: [Pushed, ...Follows],
}) {}
/** `onlyWith`: they fail where that change is in it too. That one is broken, or the two don't go together. */
export class FinishChecks extends Domain.Command("FinishChecks", {
  input: { change: Name, result: Schema.Literals(["passed", "failed"]), onlyWith: Schema.optional(Name) },
  events: [ChecksPassed, ChecksFailed, ...Follows],
}) {}
export class StopChecks extends Domain.Command("StopChecks", { input: { change: Name }, events: [ChecksFailed, ...Follows] }) {}
/** Its checks wait for a yes. */
export class AskAPerson extends Domain.Command("AskAPerson", { input: { change: Name }, events: [] }) {}
export class SayYes extends Domain.Command("SayYes", { input: { change: Name }, events: [ChecksPassed, ...Follows] }) {}
/** Straight to where Git keeps main. Nobody tells them how it ends. */
export class PushAroundTheHost extends Domain.Command("PushAroundTheHost", { input: { change: Name }, events: [PushedAround, MainMoved, CameToMain] }) {}
/** A moment later. */
export class HostHearsOfIt extends Domain.Command("HostHearsOfIt", { events: [LeftMain, MainMoved, ChecksStarted] }) {}
/** Nobody does this one: it follows. */
export class Deploy extends Domain.Command("Deploy", { events: [Deployed] }) {}

// ── What we know ────────────────────────────────────────────────────────────

const Change = Schema.Struct({
  name: Name, pushed: Schema.Boolean, onTopOf: Schema.NullOr(Name), sameLineAs: Schema.NullOr(Name),
  timesOnMain: Schema.Int, by: Schema.Literals(["nobody", "its own push", "another push"]),
  answers: Schema.Int, heard: Schema.Literals(["nothing yet", "it landed", "its checks failed", "it conflicts with main"]), about: Commit, checkedOn: Commit,
});
const Checked = Schema.Struct({
  commit: Commit, checks: Schema.Literals(["not started", "running", "passed", "failed", "it conflicts"]),
  /** The same commit may be checked again. */
  everFailed: Schema.Boolean, landed: Schema.Boolean, mainWas: Commit, deploys: Schema.Int,
});
/** `changes` in the order they were pushed, `cameToMain` in the order they got there. `around`: somebody pushed around the host. */
const State = Schema.Struct({ queue: Schema.Boolean, around: Schema.Boolean, at: Commit, changes: Schema.Array(Change), commits: Schema.Array(Checked), cameToMain: Schema.Array(Name) });
type Change = typeof Change.Type;
type Checked = typeof Checked.Type;
type State = typeof State.Type;

const nobody = { pushed: false, onTopOf: null, sameLineAs: null, timesOnMain: 0, by: "nobody", answers: 0, heard: "nothing yet", about: "", checkedOn: "" } as const;
const unchecked = { checks: "not started", everFailed: false, landed: false, mainWas: "", deploys: 0 } as const;
const change = (main: State, name: string): Change => main.changes.find((one) => one.name === name) ?? { name, ...nobody };
const commit = (main: State, id: string): Checked => main.commits.find((one) => one.commit === id) ?? { commit: id, ...unchecked };
const learn = (main: State, name: string, now: Partial<Change>): State => {
  const known = { ...change(main, name), ...now };
  return { ...main, changes: main.changes.some((one) => one.name === name) ? main.changes.map((one) => (one.name === name ? known : one)) : [...main.changes, known] };
};
const mark = (main: State, id: string, now: Partial<Checked>): State => {
  const known = { ...commit(main, id), ...now };
  return { ...main, commits: main.commits.some((one) => one.commit === id) ? main.commits.map((one) => (one.commit === id ? known : one)) : [...main.commits, known] };
};
const answer = (main: State, name: string, heard: Change["heard"], about = "", checkedOn = ""): State =>
  learn(main, name, { heard, about, checkedOn, answers: change(main, name).answers + 1 });

const after = {
  AskedForAQueue: (main: State): State => ({ ...main, queue: true }),
  Pushed: (main: State, { change, onTopOf, sameLineAs }: Pushed) => learn(main, change, { pushed: true, onTopOf: onTopOf ?? null, sameLineAs: sameLineAs ?? null }),
  PushedAround: (main: State, { change }: PushedAround): State => ({ ...learn(main, change, {}), around: true }),
  ChecksStarted: (main: State, { commit }: ChecksStarted) => mark(main, commit, { checks: "running" }),
  ChecksPassed: (main: State, { commit }: ChecksPassed) => mark(main, commit, { checks: "passed" }),
  ChecksFailed: (main: State, { commit }: ChecksFailed) => mark(main, commit, { checks: "failed", everFailed: true }),
  Conflicted: (main: State, { commit }: Conflicted) => mark(main, commit, { checks: "it conflicts" }),
  Landed: (main: State, { commit = "", mainWas = "" }: Landed) => mark(main, commit, { landed: true, mainWas }),
  MainMoved: (main: State, { to }: MainMoved): State => ({ ...main, at: to }),
  CameToMain: (main: State, { change: name, by }: CameToMain): State => ({
    ...learn(main, name, { by, timesOnMain: change(main, name).timesOnMain + 1 }), cameToMain: [...main.cameToMain.filter((one) => one !== name), name],
  }),
  LeftMain: (main: State, { change: name }: LeftMain) => learn(main, name, { timesOnMain: change(main, name).timesOnMain - 1 }),
  Refused: (main: State, { change, why, about, onTopOf }: Refused) => answer(main, change, why, about, onTopOf),
  HeardItLanded: (main: State, { change, about, onTopOf }: HeardItLanded) => answer(main, change, "it landed", about, onTopOf),
  Deployed: (main: State, { commit: id }: Deployed) => mark(main, id, { deploys: commit(main, id).deploys + 1 }),
};
type Follows = InstanceType<(typeof Follows)[number]>;
type Happened = Follows | Pushed | ChecksPassed | ChecksFailed;
const now = (main: State, happened: ReadonlyArray<Happened>): State =>
  happened.reduce((main, event) => (after[event._tag] as (main: State, event: Happened) => State)(main, event), main);

// ── What follows from what ──────────────────────────────────────────────────

/** In line: pushed, and not answered yet. */
const line = (main: State) => main.changes.filter(({ pushed, answers }) => pushed && answers === 0);

const lineOf = (main: State, name: string): string => { const { sameLineAs } = change(main, name); return sameLineAs === null ? name : lineOf(main, sameLineAs); };
const builtOn = (main: State, name: string): ReadonlyArray<string> => { const { onTopOf } = change(main, name); return onTopOf === null ? [] : [onTopOf, ...builtOn(main, onTopOf)]; };
/** What Git makes of a change on top of a commit. What it was built on comes along. Undefined: somebody it never saw changed the same line. */
const put = (main: State, name: string, on: string): string | undefined => {
  const { onTopOf } = change(main, name), below = onTopOf === null || has(on, onTopOf) ? on : put(main, onTopOf, on), saw = builtOn(main, name);
  return below === undefined || below.split(" on ").some((other) => !saw.includes(other) && lineOf(main, other) === lineOf(main, name)) ? undefined : `${name} on ${below}`;
};
/** What the queue checks: each change on top of the one ahead of it. Whoever conflicts with somebody ahead waits, and so do those behind. */
const wanted = (main: State) => {
  const all: Array<{ readonly change: string; readonly commit: string; readonly onTopOf: string }> = [];
  for (const { name } of line(main)) {
    const onTopOf = all.at(-1)?.commit ?? main.at, commit = put(main, name, onTopOf);
    if (commit === undefined) break;
    all.push({ change: name, commit, onTopOf });
  }
  return all;
};

/** The only way a commit lands: main moves to it, and whoever pushed it hears so. */
const land = (main: State, commit: string) => {
  const change = changeOf(commit), brings = commit.slice(0, -` on ${main.at}`.length).split(" on ").reverse();
  return [
    new Landed({ change, commit, mainWas: commit.endsWith(` on ${main.at}`) ? under(commit) : main.at }),
    new MainMoved({ to: commit }),
    ...brings.map((each) => new CameToMain({ change: each, by: each === change ? "its own push" : "another push" })),
  ];
};
/** The first in line lands or is refused as soon as that is clear, and then the next one is first. */
const moveOn = <Before extends Happened>(main: State, happened: ReadonlyArray<Before | Follows>): ReadonlyArray<Before | Follows> => {
  const here = now(main, happened), first = line(here)[0];
  if (!first) return happened;
  const onTopOf = here.at, about = put(here, first.name, onTopOf), go = (...more: ReadonlyArray<Follows>) => moveOn(main, [...happened, ...more]);
  if (about === undefined) {
    const about = `${first.name} on ${onTopOf}`;
    return go(new Conflicted({ commit: about }), new Refused({ change: first.name, why: "it conflicts with main", about, onTopOf }));
  }
  const landing = [...land(here, about), new HeardItLanded({ change: first.name, about, onTopOf })];
  // Without a queue nobody waits: its checks run once it landed.
  if (!here.queue) return go(new ChecksStarted({ commit: about }), ...landing);
  const { checks } = commit(here, about);
  if (checks === "passed") return go(...landing);
  if (checks === "failed") {
    const no = new Refused({ change: first.name, why: "its checks failed", about, onTopOf });
    // Whoever is behind and failed too, with this one in it: that may have been this one's fault, so it is checked again.
    return go(no, ...wanted(now(here, [no])).filter((each) => commit(here, each.commit).checks === "failed").map(({ commit }) => new ChecksStarted({ commit })));
  }
  return [...happened, ...wanted(here).filter((each) => commit(here, each.commit).checks === "not started").map(({ commit }) => new ChecksStarted({ commit }))];
};
/** The checks of a change end, where they still run. */
const end = <How extends ChecksPassed | ChecksFailed>(main: State, name: string, how: (commit: string) => How): ReadonlyArray<How | Follows> => {
  const running = main.commits.filter(({ commit, checks }) => checks === "running" && changeOf(commit) === name).map(({ commit }) => commit);
  const about = (main.queue ? wanted(main).find(({ change }) => change === name)?.commit : undefined) ?? running.at(-1);
  if (about === undefined || !running.includes(about)) return [];
  const ended = how(about);
  // One from around the host: nobody waits for an answer.
  const lands = ended._tag === "ChecksPassed" && main.queue && !change(main, name).pushed && under(about) === main.at;
  return moveOn<How>(main, [ended, ...(lands ? land(main, about) : [])]);
};
const passed = (commit: string) => new ChecksPassed({ commit }), failed = (commit: string) => new ChecksFailed({ commit });

export class Main extends Domain.Aggregate("Main", {
  id: Schema.String,
  state: State,
  initial: { queue: false, around: false, at: theStart, changes: [], commits: [], cameToMain: [] },
  commands: [AskForAQueue, PushToMain, FinishChecks, StopChecks, AskAPerson, SayYes, PushAroundTheHost, HostHearsOfIt, Deploy],
  keyOf: () => "main",
  decide: {
    AskForAQueue: (main) => (main.queue || main.changes.length > 0 ? [] : [new AskedForAQueue()]),
    PushToMain: (main, { change: name, onTopOf, sameLineAs }) =>
      main.changes.some((one) => one.name === name) || onTopOf !== undefined && !change(main, onTopOf).pushed ? []
        : moveOn(main, [new Pushed({ change: name, onTopOf, sameLineAs: main.changes.some((one) => one.name === sameLineAs) ? sameLineAs : undefined })]),
    FinishChecks: (main, { change, result, onlyWith }) => end(main, change, (commit) => (result === "passed" || onlyWith !== undefined && !has(commit, onlyWith) ? passed : failed)(commit)),
    StopChecks: (main, { change }) => end(main, change, failed),
    AskAPerson: () => [],
    SayYes: (main, { change }) => end(main, change, passed),
    PushAroundTheHost: (main, { change }) =>
      // Not in here: without a queue.
      !main.queue || main.changes.some(({ name }) => name === change) ? []
        : [new PushedAround({ change }), new MainMoved({ to: `${change} on ${main.at}` }), new CameToMain({ change, by: "its own push" })],
    HostHearsOfIt: (main) => {
      const unknown = main.at.split(" on ").filter((name) => name !== theStart && commit(main, main.at.slice(main.at.indexOf(name))).checks === "not started");
      if (!unknown.length) return [];
      const commits = unknown.map((name) => main.at.slice(main.at.indexOf(name))).reverse();
      return [...unknown.map((change) => new LeftMain({ change })), new MainMoved({ to: under(commits[0]!) }), ...commits.map((commit) => new ChecksStarted({ commit }))];
    },
    Deploy: (main) => main.commits.filter(({ checks, landed, deploys }) => landed && checks === "passed" && deploys === 0).map(({ commit }) => new Deployed({ commit })),
  },
  evolve: after,

  // ── The rules, after every single event ───────────────────────────────────
  invariants: {
    "What lands is on top of exactly what main was": (main) =>
      main.commits.every(({ commit, landed, mainWas }) => !landed || under(commit) === mainWas),
    "Only what passed ships": (main) =>
      main.commits.every(({ checks, deploys }) => deploys === 0 || checks === "passed"),
    "Only what landed ships, and only once": (main) =>
      main.commits.every(({ landed, deploys }) => deploys === 0 || landed && deploys === 1),
    // Only where main has a queue.
    "What lands has passed, on top of exactly what main was": (main) =>
      !main.queue || main.commits.every(({ commit, checks, landed, mainWas }) => !landed || checks === "passed" && under(commit) === mainWas),
    "Main is only ever at a commit that passed": (main) =>
      !main.queue || main.around || landedAndPassed(main, main.at),

    "Nobody is refused unless their checks failed, or it conflicts": (main) =>
      main.changes.every(({ name, heard }) => main.around || !refused({ heard }) || main.commits.some((one) => changeOf(one.commit) === name && became(one, heard))),
    "People hear what really became of it": (main) =>
      main.changes.every(({ heard, about }) => main.around || heard === "nothing yet" || became(commit(main, about), heard)),
    "Whoever is refused hears about their own change": (main) =>
      main.changes.every((change) => main.around || !refused(change) || changeOf(change.about) === change.name),
    "Nobody is refused because of a change that did not land": (main) =>
      main.changes.every((change) => main.around || !refused(change) || change.checkedOn === theStart || commit(main, change.checkedOn).landed),
    "Whoever hears that it landed has it on main": (main) =>
      main.changes.every(({ heard, timesOnMain }) => main.around || heard !== "it landed" || timesOnMain === 1),
    "Nobody hears two answers about one change": (main) =>
      main.changes.every(({ answers }) => main.around || answers <= 1),

    "No change is on main twice": (main) =>
      main.changes.every(({ timesOnMain }) => main.around || timesOnMain <= 1),
    "What was refused gets onto main only inside another push": (main) =>
      main.changes.every((change) => main.around || !refused(change) || change.by !== "its own push"),
    "Changes land in the order they came": (main) => {
      const landed = main.changes.filter(({ pushed, by }) => pushed && by === "its own push").map(({ name }) => name);
      return main.around || landed.join() === main.cameToMain.filter((name) => landed.includes(name)).join();
    },
  },
}) {}
const landedAndPassed = (main: State, id: string) => id === theStart || commit(main, id).landed && commit(main, id).checks === "passed";
const refused = ({ heard }: Pick<Change, "heard">) => heard === "its checks failed" || heard === "it conflicts with main";
const became = ({ checks, everFailed, landed }: Checked, heard: Change["heard"]) =>
  heard === "it landed" ? landed : heard === "its checks failed" ? everFailed : heard === "it conflicts with main" && checks === "it conflicts";

/** What landed and passed gets deployed. */
export class DeployWhatLanded extends Domain.Policy("DeployWhatLanded", { from: Main, on: [Landed, ChecksPassed] }) {}

export class Landing extends Domain.Model("Landing", {
  aggregates: [Main],
  policies: [DeployWhatLanded],

  // ── The rules once nothing moves any more ─────────────────────────────────
  eventually: {
    "Main ends at a commit that passed, also when somebody pushed around the host": ({ Main }) =>
      Main.every(({ state: main }) => !main.queue || landedAndPassed(main, main.at)),
    "What landed and passed has shipped": ({ Main }) =>
      Main.every(({ state: main }) => main.commits.every(({ landed, checks, deploys }) => !landed || checks !== "passed" || deploys === 1)),
    "Whoever pushed has heard, unless they wait for checks that still run": ({ Main }) =>
      Main.every(({ state: main }) => main.around || line(main).every(({ name }) => main.commits.some(({ commit, checks }) =>
        checks === "running" && main.changes.findIndex((one) => one.name === changeOf(commit)) <= main.changes.findIndex((one) => one.name === name)))),
  },
  // What must be able to happen: code that refuses everything keeps all the rules above.
  sometimes: {
    "A change lands": ({ Main }) => Main.some(({ state: main }) => main.changes.some(({ by }) => by === "its own push")),
    "With a queue, a change is refused because it did not pass": ({ Main }) => Main.some(({ state: main }) => main.queue && main.changes.some(({ heard }) => heard === "its checks failed")),
    "A change is refused because it conflicts with main": ({ Main }) => Main.some(({ state: main }) => main.changes.some(({ heard }) => heard === "it conflicts with main")),
    "Without a queue, a change lands and does not pass": ({ Main }) => Main.some(({ state: main }) => !main.queue && main.commits.some(({ landed, checks }) => landed && checks === "failed")),
  },
}) {}
