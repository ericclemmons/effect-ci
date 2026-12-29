// What is live, and may this commit replace it? The scenes. People own this folder.
// They start where ../landing ends: a commit is on main, and main's run of it checks it, deploys it, and then announces it.
//
//   to deploy   a step that is given a secret, since only such a step can ship anything. The host can't see what it ships, or to where.
//   live        what the last deploy left there. One that is stopped leaves half a version
//
// Not in here: whether a build is made again (../reuse), who says yes to a deploy (../approvals), and that a stopped deploy cleans up behind it.

// ── One after the other. A deploy ends only where it says so ────────────────

type Who = "Ada" | "Bob" | "Cid";
/** Ada's commit says v1, Bob's v2 and Cid's v3. */
type Happens =
  | `${Who}'s commit lands` | "Cid goes back to v1, and that lands"
  | `${Who}'s commit lands, and its run is slow` | `${Who}'s run gets to its deploy`
  | `${Who}'s deploy passes` | `${Who}'s deploy fails half way` | `the answer of ${Who}'s deploy gets lost`
  | `somebody stops ${Who}'s run` | "somebody stops Ada's run, but her deploy may still be at work"
  | "nobody can tell whether Ada's run goes on" | "it turns out that Ada's run was stopped"
  | "somebody starts Ada's commit again by hand"
  | "Bob's commit lands, on another version of Effect CI" | "Bob's commit lands, and calls its deploy step something else";
type Then = `${Who}'s deploy ${"starts" | "waits" | "is stopped" | "never starts" | "isn't needed"}` | `${"" | "half of "}v${1 | 2 | 3} is live`
  | `${Who}'s commit shows as ${"failed" | `replaced by ${Who}'s`}`;
export type Scene = { readonly name: string; readonly happens: ReadonlyArray<readonly [Happens, ...ReadonlyArray<Then>]> };

export const scenes: ReadonlyArray<Scene> = [
  // Two deploys are never at work at once.
  { name: "A deploy waits until the one before it has ended", happens: [
    ["Ada's commit lands", "Ada's deploy starts"],
    ["Bob's commit lands", "Bob's deploy waits"],
    ["Ada's deploy passes", "v1 is live", "Bob's deploy starts"],
    ["Bob's deploy passes", "v2 is live"],
  ] },
  { name: "… and so does a third one", happens: [
    ["Ada's commit lands", "Ada's deploy starts"],
    ["Bob's commit lands", "Bob's deploy waits"],
    ["Cid's commit lands", "Cid's deploy waits"],
    ["Ada's deploy passes", "v1 is live", "Bob's deploy starts"],
    ["Bob's deploy passes", "v2 is live", "Cid's deploy starts"],
    ["Cid's deploy passes", "v3 is live"],
  ] },
  { name: "… also while nobody can tell whether the first run goes on", happens: [
    ["Ada's commit lands", "Ada's deploy starts"],
    ["nobody can tell whether Ada's run goes on"],
    ["Bob's commit lands", "Bob's deploy waits"],
    ["Ada's deploy passes", "v1 is live", "Bob's deploy starts"],
    ["Bob's deploy passes", "v2 is live"],
  ] },
  { name: "… and when it turns out to be stopped, its deploy is stopped too, and the next one starts", happens: [
    ["Ada's commit lands", "Ada's deploy starts"],
    ["nobody can tell whether Ada's run goes on"],
    ["Bob's commit lands", "Bob's deploy waits"],
    ["it turns out that Ada's run was stopped", "Ada's deploy is stopped", "half of v1 is live", "Bob's deploy starts"],
    ["Bob's deploy passes", "v2 is live"],
  ] },
  { name: "Somebody stops a run: the next one stops what it left at work, and then starts", happens: [
    ["Ada's commit lands", "Ada's deploy starts"],
    ["somebody stops Ada's run"],
    ["Bob's commit lands", "Ada's deploy is stopped", "half of v1 is live", "Bob's deploy starts"],
    ["Bob's deploy passes", "v2 is live"],
  ] },
  { name: "… but while that may still be at work, it waits", happens: [
    ["Ada's commit lands", "Ada's deploy starts"],
    ["somebody stops Ada's run, but her deploy may still be at work"],
    ["Bob's commit lands", "Bob's deploy waits"],
    ["Ada's deploy passes", "v1 is live", "Bob's deploy starts"],
    ["Bob's deploy passes", "v2 is live"],
  ] },
  { name: "The answer of a deploy gets lost: it is stopped, and the next one starts", happens: [
    ["Ada's commit lands", "Ada's deploy starts"],
    ["the answer of Ada's deploy gets lost", "Ada's deploy is stopped", "half of v1 is live", "Ada's commit shows as failed"],
    ["Bob's commit lands", "Bob's deploy starts"],
    ["Bob's deploy passes", "v2 is live"],
  ] },
  { name: "Somebody stops a run while it waits: it never deploys", happens: [
    ["Ada's commit lands", "Ada's deploy starts"],
    ["Bob's commit lands", "Bob's deploy waits"],
    ["somebody stops Bob's run"],
    ["Ada's deploy passes", "v1 is live", "Bob's deploy never starts"],
  ] },

  // An older commit never replaces a newer one.
  { name: "The run of an older commit comes late: it doesn't deploy, and nothing after its deploy runs", happens: [
    ["Ada's commit lands, and its run is slow"],
    ["Bob's commit lands", "Bob's deploy starts"],
    ["Bob's deploy passes", "v2 is live"],
    ["Ada's run gets to its deploy", "Ada's deploy never starts", "Ada's commit shows as replaced by Bob's"],
  ] },
  { name: "… also when the newer deploy is still at work", happens: [
    ["Ada's commit lands, and its run is slow"],
    ["Bob's commit lands", "Bob's deploy starts"],
    ["Ada's run gets to its deploy", "Ada's deploy waits"],
    ["Bob's deploy passes", "v2 is live", "Ada's deploy never starts", "Ada's commit shows as replaced by Bob's"],
  ] },
  { name: "… but when the newer deploy fails, the older one still goes out", happens: [
    ["Ada's commit lands, and its run is slow"],
    ["Bob's commit lands", "Bob's deploy starts"],
    ["Ada's run gets to its deploy", "Ada's deploy waits"],
    ["Bob's deploy fails half way", "half of v2 is live", "Ada's deploy starts", "Bob's commit shows as failed"],
    ["Ada's deploy passes", "v1 is live"],
  ] },
  { name: "… and so it does when somebody starts it by hand", happens: [
    ["Ada's commit lands, and its run is slow"],
    ["Bob's commit lands", "Bob's deploy starts"],
    ["Bob's deploy passes", "v2 is live"],
    ["somebody starts Ada's commit again by hand", "Ada's deploy starts"],
    ["Ada's deploy passes", "v1 is live"],
  ] },

  // Going back to v1 always ends with v1 live, though nothing in it is new.
  { name: "Going back deploys the old version again", happens: [
    ["Ada's commit lands", "Ada's deploy starts"],
    ["Ada's deploy passes", "v1 is live"],
    ["Bob's commit lands", "Bob's deploy starts"],
    ["Bob's deploy passes", "v2 is live"],
    ["Cid goes back to v1, and that lands", "Cid's deploy starts"],
    ["Cid's deploy passes", "v1 is live"],
  ] },
  { name: "… also when the new version failed half way", happens: [
    ["Ada's commit lands", "Ada's deploy starts"],
    ["Ada's deploy passes", "v1 is live"],
    ["Bob's commit lands", "Bob's deploy starts"],
    ["Bob's deploy fails half way", "half of v2 is live", "Bob's commit shows as failed"],
    ["Cid goes back to v1, and that lands", "Cid's deploy starts"],
    ["Cid's deploy passes", "v1 is live"],
  ] },
  { name: "… or its answer got lost", happens: [
    ["Ada's commit lands", "Ada's deploy starts"],
    ["Ada's deploy passes", "v1 is live"],
    ["Bob's commit lands", "Bob's deploy starts"],
    ["the answer of Bob's deploy gets lost", "Bob's deploy is stopped", "half of v2 is live", "Bob's commit shows as failed"],
    ["Cid goes back to v1, and that lands", "Cid's deploy starts"],
    ["Cid's deploy passes", "v1 is live"],
  ] },
  { name: "… or it is still at work", happens: [
    ["Ada's commit lands", "Ada's deploy starts"],
    ["Ada's deploy passes", "v1 is live"],
    ["Bob's commit lands", "Bob's deploy starts"],
    ["Cid goes back to v1, and that lands", "Cid's deploy waits"],
    ["Bob's deploy passes", "v2 is live", "Cid's deploy starts"],
    ["Cid's deploy passes", "v1 is live"],
  ] },
  { name: "… or its run comes late: then v1 is still live, and stays so", happens: [
    ["Ada's commit lands", "Ada's deploy starts"],
    ["Ada's deploy passes", "v1 is live"],
    ["Bob's commit lands, and its run is slow"],
    ["Cid goes back to v1, and that lands", "Cid's deploy isn't needed"],
    ["Bob's run gets to its deploy", "Bob's deploy never starts", "Bob's commit shows as replaced by Cid's"],
  ] },
  { name: "… or it went out on another version of Effect CI", happens: [
    ["Ada's commit lands", "Ada's deploy starts"],
    ["Ada's deploy passes", "v1 is live"],
    ["Bob's commit lands, on another version of Effect CI", "Bob's deploy starts"],
    ["Bob's deploy passes", "v2 is live"],
    ["Cid goes back to v1, and that lands", "Cid's deploy starts"],
    ["Cid's deploy passes", "v1 is live"],
  ] },
  { name: "… or from a step with another name", happens: [
    ["Ada's commit lands", "Ada's deploy starts"],
    ["Ada's deploy passes", "v1 is live"],
    ["Bob's commit lands, and calls its deploy step something else", "Bob's deploy starts"],
    ["Bob's deploy passes", "v2 is live"],
    ["Cid goes back to v1, and that lands", "Cid's deploy starts"],
    ["Cid's deploy passes", "v1 is live"],
  ] },
];

// ── Tables: each line for itself ────────────────────────────────────────────

/** Everything is live, and this is new when the next commit lands. Which steps run for it? */
export const whatRunsAgain = {
  "nothing": [],
  "a file that no step reads": [],
  "a file that every step reads": ["check", "deploy", "announce"],
  "the deploy's secret": ["deploy"],
  "the deploy's secret, since the last deploy started": ["deploy"],
  "the account it deploys to": ["deploy"],
  "nothing, but the last deploy failed": ["deploy", "announce"],
  "what Bob changed since is back as it was": ["deploy", "announce"],
  "nothing, but somebody starts it by hand": ["check", "deploy", "announce"],
  "nothing, and somebody started the last commit again by hand": [],
  "nothing, but somebody deployed an older commit by hand since": ["deploy", "announce"],
} satisfies Record<string, ReadonlyArray<"check" | "deploy" | "announce">>;

/** Only a commit that landed on main deploys, whatever started its run. */
export const whoDeploys = {
  "a commit that landed on main": "deploys",
  "a commit that landed on main, in a project that calls it trunk": "deploys",
  "a commit that landed on main without a queue, and fails its check": "runs, and deploys nothing",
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
