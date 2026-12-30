// Does an earlier pass still count, as code: what somebody can do, what everybody can see, and what follows. People own this folder.
// Agents own the host, and may do there what they like as long as it keeps to this. To change what the host does, change it here first.
//
// There is one check, which reads app.txt. Its pass belongs to the content it really read, not to a commit, a branch or a
// moment: the same content again is the same pass, whoever pushed it and whatever happened in between. So many agents at work on the same files
// share one run. When it ran more than once on that content, the last answer counts. Only a run on the host gives an answer, never a laptop's.
//
// Going back must ship again (../shipping). So a step that may ship something goes by the order too, and so does what comes after it: one that is
// given a secret, and on main any step that the queue didn't check first. No branch ever takes the pass of such a step from another one.
// Where main has no queue (../landing), a step counts as checked first when that very command passed on some branch, on any content.
//
// Not in here: how the host finds out what a check read, the words that say why it ran, builds and deploys, how long anything takes.
// Accepted: whoever can push to a branch can also make up a pass there, and it counts for every branch, and for main.
// Known gap: without a queue, somewhere the check failed, and then main's own run of the very same files passed. Whoever pushes them next runs it once more.
import * as Domain from "@alchemy.run/domain";
import * as Schema from "effect/Schema";

/** The newest that fits. */
const newest = <A>(all: ReadonlyArray<A>, fits: (one: A) => boolean) => all.filter(fits).at(-1);

const Who = Schema.Literals(["Ada", "Bob"]), Yes = Schema.optional(Schema.Literal(true));
/** What app.txt says. */
const App = Schema.Literals(["v1", "v2", "v3", "v4"]);
type App = typeof App.Type;
/** What a commit has. The README is a file the check never reads, and the image is what it runs in. */
const files = { app: App, readme: Schema.optional(Schema.Literal("new")), image: Schema.optional(Schema.Literal("another")) };
interface Files { readonly app: App; readonly readme?: "new" | undefined; readonly image?: "another" | undefined }
const sameForTheCheck = (one: Files, other: Files) => one.app === other.app && one.image === other.image;

// ── Whose pass counts? One thing after the other: each check is over before the next thing happens ──

/** For whom an answer does. A failure is one for everybody. So is a pass, but not what passed on main and wasn't checked before: that is
 * for whoever starts from there when it landed, and for nobody but main when somebody ran it by hand. */
const Counts = Schema.Literals(["for everybody", "for whoever starts from main", "for main"]);
/** The check ran. A scene needn't say more, only whether it did. */
export class Ran extends Domain.Event("Ran", {
  ...files, app: Schema.optional(App), passed: Schema.optional(Schema.Boolean), counts: Schema.optional(Counts),
}) {}
/** Its pass counted. `inARun`: a run started and found it. Otherwise not even that. */
export class Reused extends Domain.Event("Reused", { inARun: Yes }) {}
/** Two that no scene says. There is a new commit, or what became of it. */
export class Committed extends Domain.Event("Committed", { ...files, is: Schema.Literals(["pushed", "queued", "landed"]) }) {}
/** Main's own run was of this, or took its pass. */
export class RanForMain extends Domain.Event("RanForMain", { ...files, passed: Schema.Boolean }) {}

/** `fails`: the check does, if it runs. */
export class PushToBranch extends Domain.Command("PushToBranch", { input: { by: Who, ...files, fails: Yes }, events: [Committed, Ran, Reused] }) {}
/** Main's queue checks it first, and then main's own run looks at it. Without a queue there is only that run. `theVeryCommit`: the one that was pushed. */
export class LandOnMain extends Domain.Command("LandOnMain", { input: { ...files, fails: Yes, theVeryCommit: Yes }, events: [Committed, Ran, Reused, RanForMain] }) {}
/** The queue checks it for main, and it never lands. */
export class QueueInVain extends Domain.Command("QueueInVain", { input: files, events: [Committed, Ran, Reused] }) {}
/** The last commit that has these files. */
export class RunByHand extends Domain.Command("RunByHand", { input: { on: Schema.Literals(["main", "Ada's branch"]), ...files, fails: Yes }, events: [Ran, RanForMain] }) {}

const Answer = Schema.Struct({ ...files, passed: Schema.Boolean, counts: Counts });
const Known = Schema.Struct({
  queue: Schema.Boolean,
  /** What the check found, oldest first. */ answers: Schema.Array(Answer),
  commits: Schema.Array(Schema.Struct({ ...files, is: Committed.fields.is })),
  /** What main's own runs were of, oldest first. */ main: Schema.Array(Schema.Struct({ ...files, passed: Schema.Boolean })),
});
type Known = typeof Known.Type;

/** The last answer on the same content counts. */
const passCounts = ({ answers }: Known, commit: Files, where: "on a branch" | "on main") =>
  newest(answers, (one) => sameForTheCheck(one, commit) && (where === "on main" || one.counts !== "for main"))?.passed === true;
/** What wasn't checked before it got to main may have shipped there. Without a queue some branch has to have passed that very command, on any content. */
const checkedFirst = ({ queue, answers, commits }: Known, commit: Files) => {
  const is = newest(commits, (one) => sameForTheCheck(one, commit) && one.readme === commit.readme)?.is;
  return queue ? is === "queued" || is === "landed" : is === "landed" && answers.some(({ image, passed, counts }) => passed && image === commit.image && counts === "for everybody");
};
const contentOf = ({ app, readme, image }: PushToBranch | LandOnMain | QueueInVain | RunByHand) => ({ app, readme, image });
const runs = (command: PushToBranch | LandOnMain | QueueInVain | RunByHand, counts: typeof Counts.Type = "for everybody") => {
  const passed = !("fails" in command && command.fails);
  return new Ran({ ...contentOf(command), passed, counts: passed ? counts : "for everybody" });
};
const isNow = (command: PushToBranch | LandOnMain | QueueInVain, is: Committed["is"]) => new Committed({ ...contentOf(command), is });
/** Its pass is there already, or it runs. */
const checks = (known: Known, command: PushToBranch | LandOnMain | QueueInVain) => (passCounts(known, command, "on a branch") ? new Reused() : runs(command));

export class Passes extends Domain.Aggregate("Passes", {
  id: Schema.String,
  state: Known,
  initial: { queue: true, answers: [], commits: [], main: [] },
  commands: [PushToBranch, LandOnMain, QueueInVain, RunByHand],
  keyOf: () => "test",
  decide: {
    PushToBranch: (known, push) => [isNow(push, "pushed"), checks(known, push)],
    QueueInVain: (known, queued) => [isNow(queued, "queued"), checks(known, queued)],
    LandOnMain: (known, landed) => {
      const ranForMain = (passed: boolean) => new RanForMain({ ...contentOf(landed), passed }), queued = checks(known, landed);
      if (known.queue) return queued._tag === "Ran" && !queued.passed ? [isNow(landed, "queued"), queued] : [isNow(landed, "landed"), queued, ranForMain(true)];
      const lands = isNow(landed, "landed"), checked = checkedFirst({ ...known, commits: [lands] }, landed), before = known.main.at(-1);
      // What may have shipped goes by the order: only what main ran right before counts.
      return (checked ? passCounts(known, landed, "on main") : before?.passed === true && sameForTheCheck(before, landed)) ? [lands, new Reused(), ranForMain(true)]
        : [lands, runs(landed, checked ? "for everybody" : "for whoever starts from main"), ranForMain(!landed.fails)];
    },
    RunByHand: (known, asked) => asked.on !== "main" ? [runs(asked)]
      : [runs(asked, checkedFirst(known, asked) ? "for everybody" : "for main"), new RanForMain({ ...contentOf(asked), passed: !asked.fails })],
  },
  evolve: {
    Ran: (known, { app, readme, image, passed = true, counts = "for everybody" }) => (app === undefined ? known : { ...known, answers: [...known.answers, { app, readme, image, passed, counts }] }),
    Reused: (known) => known,
    Committed: (known, { app, readme, image, is }) => ({ ...known, commits: [...known.commits, { app, readme, image, is }] }),
    RanForMain: (known, { app, readme, image, passed }) => ({ ...known, main: [...known.main, { app, readme, image, passed }] }),
  },
}) {}

// ── The next push comes while the check is still at work. It ends only when somebody says so ──

const push = { app: App, readme: files.readme };
const Push = Schema.Struct(push);

export class Started extends Domain.Event("Started", push) {}
/** It reads the same as one still at work, and waits for that one's answer. */
export class Waits extends Domain.Event("Waits", { ...push, for: Push }) {}
export class TookItsPass extends Domain.Event("TookItsPass", push) {}
/** One that passed before it was pushed. */
export class TookAnEarlierPass extends Domain.Event("TookAnEarlierPass", push) {}
export class Stopped extends Domain.Event("Stopped", push) {}
/** Two that no scene says: they are what somebody just did. */
export class Pushed extends Domain.Event("Pushed", { by: Schema.Literals(["Ada", "Bob", "main"]), ...push }) {}
export class Ended extends Domain.Event("Ended", { ...push, how: Schema.Literals(["passed", "failed", "stopped"]) }) {}

/** `hostHears`: the host doesn't know of it yet, until HostHearsOfIt. */
export class PushMeanwhile extends Domain.Command("PushMeanwhile", { input: { by: Who, ...push, hostHears: Schema.optional(Schema.Literal("later")) }, events: [Pushed, Stopped, Started, Waits, TookAnEarlierPass] }) {}
export class LandMeanwhile extends Domain.Command("LandMeanwhile", { input: push, events: [Pushed, Started, TookAnEarlierPass] }) {}
export class HostHearsOfIt extends Domain.Command("HostHearsOfIt", { input: push, events: [Stopped] }) {}
export class FinishCheck extends Domain.Command("FinishCheck", { input: { ...push, result: Schema.Literals(["passed", "failed"]) }, events: [Ended, TookItsPass, Started] }) {}
export class StopCheck extends Domain.Command("StopCheck", { input: push, events: [Ended, Started] }) {}

const Check = Schema.Struct({ by: Schema.Literals(["Ada", "Bob", "main"]), ...push, is: Schema.Literals(["not started", "running", "waiting", "stopped", "passed", "failed"]) });
/** `firstTime`: the check never ran before, so nobody knows what it reads. */
const Working = Schema.Struct({ firstTime: Schema.Boolean, checks: Schema.Array(Check) });
type Working = typeof Working.Type;
type Push = typeof Push.Type;

const pushOf = ({ app, readme }: Push): Push => ({ app, readme });
const samePush = (one: Push, other: Push) => one.app === other.app && one.readme === other.readme;
const now = (work: Working, push: Push, is: Working["checks"][number]["is"]): Working => ({ ...work, checks: work.checks.map((one) => (samePush(one, push) ? { ...one, is } : one)) });
/** It takes a pass there is already, or starts. */
const begins = ({ checks }: Working, push: Push) => newest(checks, ({ app, is }) => app === push.app && (is === "passed" || is === "failed"))?.is === "passed" ? new TookAnEarlierPass(pushOf(push)) : new Started(pushOf(push));
const waitingFor = ({ checks }: Working, push: Push) => checks.filter(({ by, app, is }) => is === "waiting" && app === push.app && by === checks.find((one) => samePush(one, push))?.by).map(pushOf);

export class AtWork extends Domain.Aggregate("AtWork", {
  id: Schema.String,
  state: Working,
  initial: { firstTime: false, checks: [] },
  commands: [PushMeanwhile, LandMeanwhile, HostHearsOfIt, FinishCheck, StopCheck],
  keyOf: () => "test",
  decide: {
    PushMeanwhile: (work, { by, hostHears, ...push }) => {
      const pushed = new Pushed({ by, ...pushOf(push) });
      if (hostHears === "later") return [pushed];
      const before = work.checks.filter((one) => one.by === by && (one.is === "running" || one.is === "waiting"));
      const same = before.filter(({ app }) => !work.firstTime && app === push.app), first = same.find(({ is }) => is === "running");
      return [pushed, ...before.filter((one) => !same.includes(one)).map((one) => new Stopped(pushOf(one))), first ? new Waits({ ...pushOf(push), for: pushOf(first) }) : begins(work, push)];
    },
    // Nothing is stopped on main.
    LandMeanwhile: (work, push) => [new Pushed({ by: "main", ...pushOf(push) }), begins(work, push)],
    HostHearsOfIt: (_, push) => [new Stopped(pushOf(push))],
    FinishCheck: (work, { result, ...push }) => [new Ended({ ...pushOf(push), how: result }), ...waitingFor(work, push).map((one) => (result === "passed" ? new TookItsPass(one) : new Started(one)))],
    StopCheck: (work, push) => [new Ended({ ...pushOf(push), how: "stopped" }), ...waitingFor(work, push).map((one) => new Started(one))],
  },
  evolve: {
    Pushed: (work, { by, ...push }) => ({ ...work, checks: [...work.checks, { by, ...pushOf(push), is: "not started" as const }] }),
    Started: (work, push) => now(work, push, "running"),
    Waits: (work, push) => now(work, push, "waiting"),
    TookItsPass: (work, push) => now(work, push, "passed"),
    TookAnEarlierPass: (work, push) => now(work, push, "passed"),
    Stopped: (work, push) => now(work, push, "stopped"),
    Ended: (work, { how, ...push }) => now(work, push, how),
  },
}) {}
