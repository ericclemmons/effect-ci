// Does an earlier pass still count, or does the check run again? The scenes. People own this folder.
// There is one check, which reads app.txt. Its pass counts as long as nothing it really read is different.
//
// Not in here: how the host finds out what a check read, the words that say why it ran, builds and deploys, how long anything takes.
// Accepted: whoever can push to a branch can also make up a pass there, and it counts when the branch lands.

type Then =
  | "reused"                          // its pass counts, and not even a run starts
  | "reused, in a run"                // a run starts, and finds that pass
  | "runs"
  | "runs on main"                    // the queue took the pass, main's own run doesn't
  | "runs twice";                     // for the queue, and again once it is on main

// ── What is different in the other commit? ──────────────────────────────────

/** It passed on one commit. Now there is another one:
 *      the next push   Ada's branch   Bob's new      the next change
 *      to her branch   lands          branch         lands on main */
type Changed = readonly [Then, Then, Then, Then];

export const whatChanged = {
  "nothing, it is an empty commit":                   ["reused", "reused",     "reused", "reused"],
  "a file the check didn't read":                     ["reused", "reused",     "reused", "reused"],
  "nothing, but a month went by":                     ["reused", "reused",     "reused", "reused"],
  "a file it read":                                   ["runs",   "runs",       "runs",   "runs"],
  "a file it looked for in vain is there now":        ["runs",   "runs",       "runs",   "runs"],
  "a folder it listed has one more file":             ["runs",   "runs",       "runs",   "runs"],
  "the image it runs in":                             ["runs",   "runs",       "runs",   "runs"],
  "nothing, but the host's Effect CI was updated":    ["runs",   "runs",       "runs",   "runs"],
  "nothing, but the check's secret has a new value":  ["runs",   "runs",       "runs",   "runs"],
} satisfies Record<string, Changed>;

// ── The other commit has the very same files. What is special about the check? ──

/** Ada's branch may land as the commit she pushed, or as a new one:
 *      the next push   her commit      her branch,     Bob's new    the next change
 *      to her branch   lands as it is  as a new commit branch       lands on main */
type Special = readonly [Then, Then, Then, Then, Then];

export const whatItIs = {
  "it uses the commit's id":                         ["reused", "reused",     "reused",     "reused", "reused"],
  "it reads the commit's history":                   ["runs",   "reused",     "runs",       "runs",   "runs"],
  "it reads which branch it is on":                  ["reused", "runs twice", "runs twice", "runs",   "runs"],   // in the queue, each commit has one of its own
  "it reads whether a push or the queue started it": ["reused", "runs twice", "runs twice", "reused", "reused"],
  "it is given a secret":                            ["reused", "runs",       "runs",       "runs",   "reused"],
  "it is given a secret, and uses the commit's id":  ["runs",   "runs",       "runs",       "runs",   "runs"],
  "it asks a person":                                ["runs",   "runs twice", "runs twice", "runs",   "runs"],
  "nobody knows what it read":                       ["runs",   "runs",       "runs",       "runs",   "runs"],
  "it is marked CI.always":                          ["runs",   "runs twice", "runs twice", "runs",   "runs twice"],
  "it didn't pass":                                  ["runs",   "runs",       "runs",       "runs",   "runs"],
} satisfies Record<string, Special>;

// ── Whose pass counts? One thing after the other ────────────────────────────

/** v1, v2 and v3 are what app.txt says. The README is a file the check never reads. */
type Files = `v${1 | 2 | 3}${"" | " with a new README" | " in another image"}`;
type Happens =
  | `${"Ada" | "Bob"} ${"pushes" | "lands"} ${Files}${"" | ", and it fails"}`
  | `Ada lands the very commit of ${Files}`
  | `Ada queues ${Files}, and it never lands`
  | `somebody runs ${Files} by hand on ${"main" | "Ada's branch"}${"" | ", and it fails"}`;
export type Story = ReadonlyArray<readonly [Happens, Then]>;

export const stories: Readonly<Record<string, Story>> = {
  "What passed on a branch isn't run again when it lands, nor by whoever starts from there": [
    ["Ada pushes v2", "runs"],
    ["Ada lands v2", "reused"],
    ["Bob pushes v2 with a new README", "reused"],
  ],
  "… also when it was an earlier commit of the branch that passed": [
    ["Ada pushes v2", "runs"],
    ["Ada pushes v2 with a new README", "reused"],
    ["Ada lands v2 with a new README", "reused"],
  ],
  "One branch's pass never counts for another branch": [
    ["Ada pushes v2", "runs"],
    ["Bob pushes v2", "runs"],
  ],
  "What a branch reused from main is still main's: once main moved on, it no longer counts": [
    ["Ada lands v1", "runs"],
    ["Bob pushes v1 with a new README", "reused"],
    ["Ada lands v2", "runs"],
    ["Bob lands v1 with a new README", "runs"],
  ],
  "Changed and changed back: it is checked each time": [
    ["Ada lands v1", "runs"],
    ["Ada lands v2", "runs"],
    ["Ada lands v1", "runs"],
    ["Ada lands v1", "reused"],
  ],
  "… also when it was the image": [
    ["Ada lands v1", "runs"],
    ["Ada lands v1 in another image", "runs"],
    ["Ada lands v1", "runs"],
    ["Ada pushes v2", "runs"],
    ["Ada pushes v2 in another image", "runs"],
    ["Ada pushes v2", "runs"],
  ],
  "After a failure, the pass before it no longer counts": [
    ["Ada pushes v2", "runs"],
    ["Ada pushes v3, and it fails", "runs"],
    ["Ada lands v2", "runs"],
  ],
  "Two branches with the same files: what the last one found counts": [
    ["Ada pushes v2", "runs"],
    ["Bob pushes v2, and it fails", "runs"],
    ["Ada lands v2", "runs"],
  ],
  "A change that fails and stays off main takes nothing away from main": [
    ["Ada lands v1", "runs"],
    ["Ada lands v2, and it fails", "runs"],
    ["Ada lands v1 with a new README", "reused"],
  ],
  "What passed for main but never landed counts for nobody": [
    ["Ada queues v2, and it never lands", "runs"],
    ["Bob pushes v2", "runs"],
    ["Bob lands v2", "reused"],
  ],
  "A run by hand always runs, and the next change on main goes by its result": [
    ["Ada lands v1", "runs"],
    ["somebody runs v1 by hand on main", "runs"],
    ["Ada lands v1", "reused, in a run"],
    ["somebody runs v1 by hand on main, and it fails", "runs"],
    ["Ada lands v1 with a new README", "runs on main"],
  ],
  "… and so does whoever starts from there": [
    ["Ada lands v1", "runs"],
    ["somebody runs v1 by hand on main, and it fails", "runs"],
    ["Bob pushes v1", "runs"],
  ],
  "A run by hand of an older version: what lands next is checked again": [
    ["Ada lands v1", "runs"],
    ["Ada lands v2", "runs"],
    ["somebody runs v1 by hand on main", "runs"],
    ["Ada lands v2 with a new README", "runs on main"],
  ],
  "What a run by hand passed counts for no other branch": [
    ["Ada lands v1", "runs"],
    ["somebody runs v1 by hand on main", "runs"],
    ["Bob pushes v1", "runs"],
  ],
  "… nor does what main had passed before it, when it was of something that never landed": [
    ["Ada lands v1", "runs"],
    ["Ada pushes v2", "runs"],
    ["somebody runs v2 by hand on main", "runs"],
    ["Bob pushes v1", "runs"],
  ],
  "What a run by hand passed on a branch doesn't count for main": [
    ["Ada pushes v2, and it fails", "runs"],
    ["somebody runs v2 by hand on Ada's branch", "runs"],
    ["Ada lands the very commit of v2", "runs"],
  ],
};

// ── Something is pushed while the check is still at work ────────────────────

type Second = "runs" | "waits for it, and takes its pass" | "waits for it, then runs";
export const atWork: Readonly<Record<string, readonly [theFirst: "goes on" | "is stopped", theSecond: Second]>> = {
  "Ada pushed, and then pushes a change to what it reads": ["is stopped", "runs"],
  "Ada pushed, and then pushes a change to something else": ["goes on", "waits for it, and takes its pass"],
  "Ada pushed, and then pushes a change to something else, but the first one fails": ["goes on", "waits for it, then runs"],
  "Ada pushed, and then pushes a change to something else, but somebody stops the first run": ["is stopped", "waits for it, then runs"],
  "Ada pushed for the first time ever, so nobody knows what it reads, and then pushes a change to something else": ["is stopped", "runs"],
  "Ada pushed twice, and the host hears of the older push last": ["goes on", "runs"],
  "Ada pushed, and then Bob pushes a change to what it reads": ["goes on", "runs"],
  "main checks what landed, and then a change to what it reads lands": ["goes on", "runs"],
};

// ── A run says that its steps passed. Which later run takes its word for it? ──

export const whoseWord: Readonly<Record<string, ReadonlyArray<string>>> = {
  "the queue's run of a commit": ["main's run of that commit, once it landed"],
  "the queue's run of another commit, changed to name this one": [],
  "a run of a branch": [],
  "main's own run": [],
  "a run by hand": [],
};
