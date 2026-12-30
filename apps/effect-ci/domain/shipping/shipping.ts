// What is live, and may this commit replace it? As code: what can happen, what everybody can see, what follows, and the rules. People own this folder.
// It starts where ../landing ends: a commit is on main, and main's run of it checks it, deploys it, and then announces it.
//
//   to deploy   a step that is given a secret, since only such a step can ship anything. The host can't see what it ships, or to where
//   live        what the last deploy left there. One that is stopped leaves half a version
//   a commit    goes by who made it. What it brings is a version: two commits may bring the same one
//
// Not in here: whether a build is made again (../reuse), who says yes to a deploy (../approvals), and that a stopped deploy cleans up behind it.
// Not in the model: somebody starts a commit by hand whose own run still goes on.
import * as Domain from "@alchemy.run/domain";
import * as Schema from "effect/Schema";

const Commit = Schema.String, Version = Schema.String;

// ── What everybody can see ──────────────────────────────────────────────────
// A field with `optional` is what a scene needn't say. An implementation always does.

/** `anotherWay`: on another version of Effect CI, or from a step with another name. */
export class Landed extends Domain.Event("Landed", { commit: Commit, version: Version, anotherWay: Schema.Boolean }) {}
/** Its run gets to its deploy. */
export class ReachedItsDeploy extends Domain.Event("ReachedItsDeploy", { commit: Commit, byHand: Schema.Boolean }) {}

export class DeployStarts extends Domain.Event("DeployStarts", { commit: Commit }) {}
/** Another one is at work. */
export class DeployWaits extends Domain.Event("DeployWaits", { commit: Commit }) {}
/** The host stops what a run left at work. */
export class DeployIsStopped extends Domain.Event("DeployIsStopped", { commit: Commit }) {}
export class DeployNeverStarts extends Domain.Event("DeployNeverStarts", { commit: Commit }) {}
/** What it brings is live already. */
export class DeployIsntNeeded extends Domain.Event("DeployIsntNeeded", { commit: Commit }) {}

export class IsLive extends Domain.Event("IsLive", { version: Version, from: Schema.optional(Commit) }) {}
export class HalfIsLive extends Domain.Event("HalfIsLive", { version: Version, from: Schema.optional(Commit) }) {}
export class Announced extends Domain.Event("Announced", { commit: Commit }) {}

export class ShowsAsFailed extends Domain.Event("ShowsAsFailed", { commit: Commit }) {}
export class ShowsAsReplaced extends Domain.Event("ShowsAsReplaced", { commit: Commit, by: Commit }) {}

export class RunStopped extends Domain.Event("RunStopped", { commit: Commit, deployMayStillWork: Schema.Boolean }) {}
export class LostTrack extends Domain.Event("LostTrack", { commit: Commit }) {}

// ── What can happen ─────────────────────────────────────────────────────────

const Follows = [DeployStarts, DeployWaits, DeployIsStopped, DeployNeverStarts, DeployIsntNeeded, IsLive, HalfIsLive, Announced, ShowsAsFailed, ShowsAsReplaced] as const;

/** `itsRun: "is slow"`: it gets to its deploy later. */
export class Land extends Domain.Command("Land", {
  input: {
    commit: Commit, version: Version, itsRun: Schema.optional(Schema.Literal("is slow")),
    onAnother: Schema.optional(Schema.Literals(["version of Effect CI", "name for its deploy step"])),
  },
  events: [Landed, ReachedItsDeploy, ...Follows],
}) {}
export class GetToTheDeploy extends Domain.Command("GetToTheDeploy", { input: { commit: Commit }, events: [ReachedItsDeploy, ...Follows] }) {}
export class StartByHand extends Domain.Command("StartByHand", { input: { commit: Commit }, events: [ReachedItsDeploy, ...Follows] }) {}
export class EndDeploy extends Domain.Command("EndDeploy", {
  input: { commit: Commit, how: Schema.Literals(["passes", "fails half way", "its answer gets lost"]) },
  events: [...Follows],
}) {}
export class StopRun extends Domain.Command("StopRun", {
  input: { commit: Commit, itsDeploy: Schema.optional(Schema.Literal("may still be at work")) },
  events: [RunStopped],
}) {}
/** Nobody can tell whether its run goes on. */
export class LoseTrack extends Domain.Command("LoseTrack", { input: { commit: Commit }, events: [LostTrack] }) {}
/** Now they can: it was stopped. */
export class FindOutItWasStopped extends Domain.Command("FindOutItWasStopped", { input: { commit: Commit }, events: [RunStopped, ...Follows] }) {}

// ── What we know ────────────────────────────────────────────────────────────

/** `deployed`: once, or it didn't need to. `replacedBy`, `announced`: what people were told. */
const Known = Schema.Struct({
  commit: Commit, version: Version, anotherWay: Schema.Boolean, byHand: Schema.Boolean,
  run: Schema.Literals(["goes on", "was stopped", "nobody can tell"]), stoppable: Schema.Boolean,
  deploy: Schema.Literals(["not yet", "waits", "at work", "passed", "not needed", "failed", "never started"]),
  deployed: Schema.Boolean, replacedBy: Schema.NullOr(Commit), announced: Schema.Boolean,
});
/** `landed`: oldest first. `line`: whose deploy is at work, then who waits. */
const State = Schema.Struct({
  landed: Schema.Array(Known), line: Schema.Array(Commit),
  live: Schema.NullOr(Schema.Struct({ version: Version, half: Schema.Boolean, from: Commit })),
});
type Known = typeof Known.Type;
type State = typeof State.Type;

const the = (live: State, commit: string) => live.landed.find((one) => one.commit === commit);
const learn = (live: State, commit: string, now: Partial<Known>): State => ({ ...live, landed: live.landed.map((one) => (one.commit === commit ? { ...one, ...now } : one)) });
const leaves = (live: State, commit: string, now: Partial<Known>): State => ({ ...learn(live, commit, now), line: live.line.filter((one) => one !== commit) });
const newerThan = (live: State, commit: string) => live.landed.slice(live.landed.findIndex((one) => one.commit === commit) + 1);

const after = {
  Landed: (live: State, { commit, version, anotherWay }: Landed): State => ({ ...live, landed: [...live.landed,
    { commit, version, anotherWay, byHand: false, run: "goes on", stoppable: true, deploy: "not yet", deployed: false, replacedBy: null, announced: false }] }),
  ReachedItsDeploy: (live: State, { commit, byHand }: ReachedItsDeploy) => learn(live, commit, { byHand, run: "goes on", stoppable: true, deploy: "not yet", replacedBy: null, announced: false }),
  DeployWaits: (live: State, { commit }: DeployWaits): State => ({ ...learn(live, commit, { deploy: "waits" }), line: [...live.line, commit] }),
  DeployStarts: (live: State, { commit }: DeployStarts): State => ({ ...learn(live, commit, { deploy: "at work" }), line: [...new Set([...live.line, commit])] }),
  DeployIsStopped: (live: State, { commit }: DeployIsStopped) => leaves(live, commit, { deploy: "failed" }),
  DeployNeverStarts: (live: State, { commit }: DeployNeverStarts) => leaves(live, commit, { deploy: "never started" }),
  DeployIsntNeeded: (live: State, { commit }: DeployIsntNeeded) => leaves(live, commit, { deploy: "not needed", deployed: true }),
  IsLive: (live: State, { version, from = "" }: IsLive): State => ({ ...leaves(live, from, { deploy: "passed", deployed: true }), live: { version, half: false, from } }),
  HalfIsLive: (live: State, { version, from = "" }: HalfIsLive): State => ({ ...leaves(live, from, { deploy: "failed" }), live: { version, half: true, from } }),
  Announced: (live: State, { commit }: Announced) => learn(live, commit, { announced: true }),
  ShowsAsFailed: (live: State, _: ShowsAsFailed) => live,
  ShowsAsReplaced: (live: State, { commit, by }: ShowsAsReplaced) => learn(live, commit, { replacedBy: by }),
  RunStopped: (live: State, { commit, deployMayStillWork }: RunStopped) => learn(live, commit, { run: "was stopped", stoppable: !deployMayStillWork }),
  LostTrack: (live: State, { commit }: LostTrack) => learn(live, commit, { run: "nobody can tell" }),
};
type Follows = InstanceType<(typeof Follows)[number]>;
type Happened = Follows | Landed | ReachedItsDeploy | RunStopped | LostTrack;
const now = (live: State, happened: ReadonlyArray<Happened>): State =>
  happened.reduce((live, event) => (after[event._tag] as (live: State, event: Happened) => State)(live, event), live);

// ── What follows from what ──────────────────────────────────────────────────

const deployed = (one: Known) => one.deployed;
/** The very same thing went out last, and all of it: whatever shipped since would have to be replaced. */
const isLiveAlready = ({ live, landed }: State, { version, anotherWay }: Known) => {
  const last = landed.find(({ commit }) => commit === live?.from);
  return live !== null && !live.half && live.version === version && last?.anotherWay === anotherWay;
};

/** Whoever is first in line goes, as soon as nobody is at work. */
const next = (live: State): ReadonlyArray<Follows> => {
  const first = live.landed.find(({ commit }) => commit === live.line[0]);
  if (!first) return [];
  const { commit, version } = first;
  if (first.deploy === "at work") {
    // Nobody waits for a run that was stopped: the host stops what it left at work.
    if (live.line.length === 1 || first.run !== "was stopped" || !first.stoppable) return [];
    const stops = [new DeployIsStopped({ commit }), new HalfIsLive({ version, from: commit })];
    return [...stops, ...next(now(live, stops))];
  }
  const newest = newerThan(live, commit).filter(deployed).at(-1);
  const goes: ReadonlyArray<Follows> = first.run === "was stopped" ? [new DeployNeverStarts({ commit })]
    : newest && !first.byHand ? [new DeployNeverStarts({ commit }), new ShowsAsReplaced({ commit, by: newest.commit })]
      : [new DeployStarts({ commit })];
  return [...goes, ...next(now(live, goes))];
};
const reach = (live: State, commit: string, byHand: boolean): ReadonlyArray<ReachedItsDeploy | Follows> => {
  const reached = new ReachedItsDeploy({ commit, byHand }), here = now(live, [reached]), it = the(here, commit)!;
  if (!byHand && !here.line.length && isLiveAlready(here, it)) return [reached, new DeployIsntNeeded({ commit })];
  const joins = now(here, [new DeployWaits({ commit })]), goes = next(joins);
  // Whoever goes at once never waited.
  return [reached, ...(the(now(joins, goes), commit)!.deploy === "waits" ? [new DeployWaits({ commit })] : []), ...goes];
};
const end = (live: State, happened: ReadonlyArray<Follows>, then: ReadonlyArray<Follows>): ReadonlyArray<Follows> => [...happened, ...next(now(live, happened)), ...then];

/** What is live, and everybody who wants to replace it. */
export class Live extends Domain.Aggregate("Live", {
  id: Schema.String,
  state: State,
  initial: { landed: [], line: [], live: null },
  commands: [Land, GetToTheDeploy, StartByHand, EndDeploy, StopRun, LoseTrack, FindOutItWasStopped],
  keyOf: () => "live",
  decide: {
    Land: (live, { commit, version, itsRun, onAnother }) => {
      if (the(live, commit)) return [];
      const lands = new Landed({ commit, version, anotherWay: onAnother !== undefined });
      return itsRun === "is slow" ? [lands] : [lands, ...reach(now(live, [lands]), commit, false)];
    },
    GetToTheDeploy: (live, { commit }) => (the(live, commit)?.deploy === "not yet" ? reach(live, commit, false) : []),
    StartByHand: (live, { commit }) => (the(live, commit) && !live.line.includes(commit) ? reach(live, commit, true) : []),
    EndDeploy: (live, { commit, how }) => {
      const it = the(live, commit);
      if (it?.deploy !== "at work") return [];
      const { version } = it, goesOn = it.run !== "was stopped";
      if (how === "passes") return end(live, [new IsLive({ version, from: commit })], goesOn ? [new Announced({ commit })] : []);
      const half = new HalfIsLive({ version, from: commit }), failed = goesOn ? [new ShowsAsFailed({ commit })] : [];
      // It may still be at work, so it is stopped first.
      return end(live, how === "fails half way" ? [half] : [new DeployIsStopped({ commit }), half], failed);
    },
    StopRun: (live, { commit, itsDeploy }) => (live.line.includes(commit) && the(live, commit)!.run === "goes on" ? [new RunStopped({ commit, deployMayStillWork: itsDeploy !== undefined })] : []),
    LoseTrack: (live, { commit }) => (live.line.includes(commit) && the(live, commit)!.run === "goes on" ? [new LostTrack({ commit })] : []),
    FindOutItWasStopped: (live, { commit }) => {
      if (the(live, commit)?.run !== "nobody can tell") return [];
      const stopped = new RunStopped({ commit, deployMayStillWork: false });
      return [stopped, ...next(now(live, [stopped]))];
    },
  },
  evolve: after,

  // ── The rules, after every single event ───────────────────────────────────
  invariants: {
    "Two deploys are never at work at once": ({ landed }) => landed.filter(({ deploy }) => deploy === "at work").length <= 1,
    "An older commit never replaces a newer one, unless somebody starts it by hand": (live) =>
      live.landed.every(({ commit, deploy, byHand }) => deploy !== "at work" || byHand || !newerThan(live, commit).some(deployed)),
    "Whoever deployed, or didn't need to, is live until somebody newer deploys or somebody starts one by hand": (live) => {
      const last = live.landed.filter(deployed).at(-1), from = live.live && the(live, live.live.from);
      return !last || !from || from.byHand || newerThan(live, last.commit).includes(from) || live.live!.version === last.version && !live.live!.half;
    },
    "Whoever is replaced, is so by somebody newer who deployed": (live) =>
      live.landed.every(({ commit, replacedBy }) => replacedBy === null || newerThan(live, commit).some((one) => one.commit === replacedBy && deployed(one))),
    "Nothing is announced that didn't deploy": ({ landed }) => landed.every((one) => !one.announced || deployed(one)),
  },
}) {}

export class Shipping extends Domain.Model("Shipping", {
  aggregates: [Live],
  policies: [],
  // ── The rules once nothing moves any more ─────────────────────────────────
  eventually: {
    "A deploy waits only while another one is at work": ({ Live }) =>
      Live.every(({ state: { landed } }) => landed.every(({ deploy }) => deploy !== "waits") || landed.some(({ deploy }) => deploy === "at work")),
  },
  // What must be able to happen: code that never deploys keeps all the rules above.
  sometimes: {
    "A version is live": ({ Live }) => Live.some(({ state: { live } }) => live?.half === false),
    "Only half of one is": ({ Live }) => Live.some(({ state: { live } }) => live?.half === true),
    "A deploy waits": ({ Live }) => Live.some(({ state: { landed } }) => landed.some(({ deploy }) => deploy === "waits")),
    "A newer commit replaces an older one": ({ Live }) => Live.some(({ state: { landed } }) => landed.some(({ replacedBy }) => replacedBy !== null)),
    "A deploy isn't needed": ({ Live }) => Live.some(({ state: { landed } }) => landed.some(({ deploy }) => deploy === "not needed")),
  },
}) {}
