// What is live, and may this commit replace it? The scenes. People own this folder.
// They start where ../landing ends: Ada's commit is on main, then Bob's. Main's run of each one checks it, deploys it, and then announces it.
//
//   to deploy   a step that is given a secret, since only such a step can ship anything. The host can't see what it ships, or to where.
//   live        what the last deploy left there
//
// Not in here: whether a build is made again (../reuse), who says yes to a deploy (../approvals), and that a stopped deploy cleans up behind it.

/** Ada's deploy is at work when Bob's run gets to its own. Two deploys are never at work at once: the one that starts last is live in the end. */
export const whenAdaIsStillDeploying = {
  "her run goes on": "his waits until hers has ended",
  "nobody can tell whether her run goes on": "his waits until hers has ended",
  "nobody can tell at first, and then her run turns out to be stopped": "hers is stopped, then his starts",
  "somebody stopped her run": "hers is stopped, then his starts",
  "somebody stopped her run, but her deploy may still be at work": "his waits until hers has ended",
  "the answer of her deploy got lost": "hers is stopped, then his starts",
  "her run goes on, and somebody stops his while it waits": "his never starts",
  "her run goes on, and Cid's commit lands too": "his waits until hers has ended, and Cid's until his has",
} satisfies Record<string, "his waits until hers has ended" | "his waits until hers has ended, and Cid's until his has" | "hers is stopped, then his starts" | "his never starts">;

/** Bob's run gets to its deploy before Ada's does, though her commit landed first. What becomes of hers? */
export const whenBobIsFirst = {
  "his deploy passed": "his replaces hers: it never starts, and nothing after it runs",
  "his deploy is at work, and passes": "his replaces hers: it never starts, and nothing after it runs",
  "his deploy is at work, and fails": "hers starts after his",
  "his deploy passed, and somebody starts her commit again by hand": "hers starts after his",
} satisfies Record<string, "his replaces hers: it never starts, and nothing after it runs" | "hers starts after his">;

/** Ada's v1 is live, Bob's v2 lands, and then Cid goes back to v1. In the end v1 is live again, whatever became of Bob's run. */
export const goingBack = [
  "it deployed",
  "its deploy failed halfway",
  "the answer of its deploy got lost",
  "its deploy is still at work",
  "it comes after Cid's",
  "it never started",
  "it deployed, with another version of Effect CI",
  "it deployed, in a step with another name",
] as const;

/** Everything is live, and this is new when the next commit lands. Which steps run for it? */
export const whatRunsAgain = {
  "nothing": [],
  "a file that no step reads": [],
  "a file that every step reads": ["check", "deploy", "announce"],
  "the deploy's secret": ["deploy"],
  "the deploy's secret, since the last deploy started": ["deploy"],
  "the account it deploys to": ["deploy"],
  "nothing, but the last deploy failed": ["deploy", "announce"],
  "nothing, but the last two checks were at work at once": ["check"],
  "nothing, but somebody starts it by hand": ["check", "deploy", "announce"],
  "nothing, and somebody started the last commit again by hand": [],
  "nothing, but somebody deployed an older commit by hand since": ["check", "deploy", "announce"],
} satisfies Record<string, ReadonlyArray<"check" | "deploy" | "announce">>;

/** Only a commit that landed on main deploys, whatever started its run. */
export const whoDeploys = {
  "a commit that landed on main": "deploys",
  "a commit that landed on main, in a project that calls it trunk": "deploys",
  "a commit that waits to land": "runs, and deploys nothing",
  "a commit on another branch": "runs, and deploys nothing",
  "a commit on another branch, that landed on main too": "runs, and deploys nothing",
  "somebody starts main by hand, at a commit that landed": "deploys",
  "somebody starts main by hand, at one that didn't": "doesn't run",
  "somebody starts another branch by hand": "runs, and deploys nothing",
  "the schedule, and main is at a commit that landed": "deploys",
  "the schedule, and main is at one that didn't": "doesn't run",
  "an alert from outside, and main is at a commit that landed": "deploys",
  "an alert from outside, and main is at one that didn't": "doesn't run",
} satisfies Record<string, "deploys" | "runs, and deploys nothing" | "doesn't run">;
