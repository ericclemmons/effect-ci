// Does an earlier pass still count, or does the check run again? The scenes. People own this folder.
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

type Then =
  | "reused"                          // its pass counts, and not even a run starts
  | "reused, in a run"                // a run starts, and finds that pass
  | "runs"
  | "runs on main"                    // the queue took the pass, main's own run doesn't
  | "runs twice";                     // for the queue, and again once it is on main

/** Where the other commit is, for each table below. */
export const columns = {
  whatChanged: ["Ada pushes again to her branch", "Bob pushes to his own branch", "her branch lands", "Bob starts a branch from main", "the next change lands on main"],
  withoutAQueue: ["her commit lands as it is", "her branch lands as a new commit", "the next change lands on main"],
  whatItIs: ["Ada pushes again to her branch", "Bob pushes to his own branch", "her commit lands as it is", "her branch lands as a new commit", "Bob starts a branch from main", "the next change lands on main"],
} as const;

// ── What is different in the other commit? ──────────────────────────────────

/** The check passed on one commit. Now there is another one, in one of these places. */
type Changed = readonly [Then, Then, Then, Then, Then];

export const whatChanged = {
  "nothing, it is an empty commit":                   ["reused", "reused", "reused",     "reused", "reused"],
  "a file the check didn't read":                     ["reused", "reused", "reused",     "reused", "reused"],
  "nothing, but a month went by":                     ["reused", "reused", "reused",     "reused", "reused"],
  "a file it read":                                   ["runs",   "runs",   "runs",       "runs",   "runs"],
  "a file it looked for in vain is there now":        ["runs",   "runs",   "runs",       "runs",   "runs"],
  "a folder it listed has one more file":             ["runs",   "runs",   "runs",       "runs",   "runs"],
  "the image it runs in":                             ["runs",   "runs",   "runs",       "runs",   "runs"],
  "nothing, but the host's Effect CI was updated":    ["runs",   "runs",   "runs",       "runs",   "runs"],
  "nothing, but the check's secret has a new value":  ["runs",   "runs",   "runs",       "runs",   "runs"],
} satisfies Record<string, Changed>;

// ── The other commit has the very same files. What is special about the check? ──

/** Ada's branch may land as the commit she pushed, or as a new one. */
type Special = readonly [Then, Then, Then, Then, Then, Then];

export const whatItIs = {
  "it uses the commit's id":                         ["reused", "reused", "reused",     "reused",     "reused", "reused"],
  "it reads the commit's history":                   ["runs",   "runs",   "reused",     "runs",       "runs",   "runs"],
  "it reads which branch it is on":                  ["reused", "runs",   "runs twice", "runs twice", "runs",   "runs"],   // in the queue, each commit has one of its own
  "it reads whether a push or the queue started it": ["reused", "reused", "runs",       "runs",       "reused", "reused"],   // main's own run is a push again, as Ada's was
  "it is given a secret":                            ["reused", "runs",   "runs",       "runs",       "runs",   "reused"],
  "it is given a secret, and uses the commit's id":  ["runs",   "runs",   "runs",       "runs",       "runs",   "runs"],
  "it asks a person":                                ["runs",   "runs",   "runs twice", "runs twice", "runs",   "runs"],
  "nobody knows what it read":                       ["runs",   "runs",   "runs",       "runs",       "runs",   "runs"],
  "it comes after a step that is given a secret":    ["reused", "runs",   "reused, in a run", "reused, in a run", "reused, in a run", "reused"],   // by the order: what ran last
  "it comes after a deploy, which only main runs":   ["reused", "reused", "runs on main", "runs on main", "reused", "reused"],   // a smoke test: what passed without the deploy says nothing of what is live
  "it is marked CI.always":                          ["runs",   "runs",   "runs twice", "runs twice", "runs",   "runs twice"],
  "it didn't pass":                                  ["runs",   "runs",   "runs",       "runs",       "runs",   "runs"],
} satisfies Record<string, Special>;

/** The same without a queue: a change lands before main's own run checks it, and that run takes what the branch passed. */
export const withoutAQueue = {
  "nothing":                                         ["reused", "reused",     "reused"],
  "it is given a secret":                            ["runs",   "runs",       "reused"],
  "it comes after a step that is given a secret":    ["runs",   "runs",       "reused"],     // never by a branch's pass
  "it comes after a deploy, which only main runs":   ["runs",   "runs",       "reused"],
  "it didn't pass":                                  ["runs",   "runs",       "runs"],
} satisfies Record<string, readonly [Then, Then, Then]>;

// ── Whose pass counts? One thing after the other ────────────────────────────

/** v1, v2 and v3 are what app.txt says. The README is a file the check never reads. */
type Files = `v${1 | 2 | 3}${"" | " with a new README" | " in another image"}`;
type Happens =
  | `${"Ada" | "Bob"} ${"pushes" | "lands"} ${Files}${"" | ", and it fails"}`
  | `Ada lands the very commit of ${Files}`
  | `Ada queues ${Files}, and it never lands`
  | `somebody runs ${Files} by hand on ${"main" | "Ada's branch"}${"" | ", and it fails"}`;
export type Story = { readonly name: string; readonly happens: ReadonlyArray<readonly [Happens, Then]> };

/** Main has no queue: `lands` is before its check. */
export const storiesWithoutAQueue: ReadonlyArray<Story> = [
  { name: "Without a queue, what passed on a branch isn't run again when it lands", happens: [
    ["Ada pushes v2", "runs"],
    ["Ada lands v2", "reused"],
    ["Bob pushes v2 with a new README", "reused"],
  ] },
  { name: "Without a queue, a red commit is on main, and counts as passed for nobody", happens: [
    ["Ada lands v2, and it fails", "runs"],
    ["Bob pushes v2", "runs"],
  ] },
  { name: "… not for the next commit on main either", happens: [
    ["Ada lands v2, and it fails", "runs"],
    ["Bob lands v2 with a new README", "runs"],
  ] },
  { name: "… also when the same files passed on a branch before", happens: [
    ["Ada pushes v2", "runs"],
    ["somebody runs v2 by hand on main, and it fails", "runs"],
    ["Bob pushes v2", "runs"],
    ["Ada lands v2 with a new README", "reused, in a run"],
  ] },
  { name: "Without a queue, changed and changed back: what only main ever ran may have shipped, so it runs again", happens: [
    ["Ada lands v1", "runs"],
    ["Ada lands v2", "runs"],
    ["Ada lands v1", "runs"],
  ] },
  { name: "… and what a branch checked is a check, so its pass counts again", happens: [
    ["Ada pushes v1", "runs"],
    ["Ada lands v1", "reused"],
    ["Ada pushes v2", "runs"],
    ["Ada lands v2", "reused"],
    ["Ada lands v1", "reused"],
  ] },
];

export const stories: ReadonlyArray<Story> = [
  { name: "What passed on a branch isn't run again when it lands, nor by whoever starts from there", happens: [
    ["Ada pushes v2", "runs"],
    ["Ada lands v2", "reused"],
    ["Bob pushes v2 with a new README", "reused"],
  ] },
  { name: "… also when it was an earlier commit of the branch that passed", happens: [
    ["Ada pushes v2", "runs"],
    ["Ada pushes v2 with a new README", "reused"],
    ["Ada lands v2 with a new README", "reused"],
  ] },
  { name: "Two agents on two branches with the same files: it runs once", happens: [
    ["Ada pushes v2", "runs"],
    ["Bob pushes v2", "reused"],
    ["Bob lands v2", "reused"],
    ["Ada lands v2 with a new README", "reused"],
  ] },
  { name: "… also when Ada went on to something else since", happens: [
    ["Ada pushes v2", "runs"],
    ["Ada pushes v3", "runs"],
    ["Bob pushes v2 with a new README", "reused"],
  ] },
  { name: "Other files are another check: Bob's change runs, whatever passed for Ada", happens: [
    ["Ada pushes v2", "runs"],
    ["Bob pushes v3", "runs"],
    ["Ada pushes v3", "reused"],
  ] },
  { name: "A failure is never taken from another branch: it runs there itself", happens: [
    ["Ada pushes v2, and it fails", "runs"],
    ["Bob pushes v2", "runs"],
    ["Ada pushes v2 with a new README", "reused"],
  ] },
  { name: "What passed on main counts for the same files, whatever landed since", happens: [
    ["Ada lands v1", "runs"],
    ["Bob pushes v1 with a new README", "reused"],
    ["Ada lands v2", "runs"],
    ["Bob lands v1 with a new README", "reused"],
  ] },
  { name: "Changed and changed back: the first pass counts again", happens: [
    ["Ada lands v1", "runs"],
    ["Ada lands v2", "runs"],
    ["Ada lands v1", "reused"],
    ["Ada lands v2", "reused"],
  ] },
  { name: "… also on a branch", happens: [
    ["Ada pushes v2", "runs"],
    ["Ada pushes v3", "runs"],
    ["Ada pushes v2", "reused"],
    ["Ada lands v2", "reused"],
  ] },
  { name: "… and when she goes back to what main has", happens: [
    ["Ada lands v1", "runs"],
    ["Ada pushes v2", "runs"],
    ["Ada pushes v1", "reused"],
  ] },
  { name: "… also when it was the image", happens: [
    ["Ada lands v1", "runs"],
    ["Ada lands v1 in another image", "runs"],
    ["Ada lands v1", "reused, in a run"],
    ["Ada pushes v2", "runs"],
    ["Ada pushes v2 in another image", "runs"],
    ["Ada pushes v2", "reused, in a run"],
  ] },
  { name: "A failure takes nothing away from the pass of other files", happens: [
    ["Ada pushes v2", "runs"],
    ["Ada pushes v3, and it fails", "runs"],
    ["Ada lands v2", "reused"],
  ] },
  { name: "After a failure of the very same files, the pass before it no longer counts", happens: [
    ["Ada pushes v2", "runs"],
    ["somebody runs v2 by hand on Ada's branch, and it fails", "runs"],
    ["Ada pushes v3", "runs"],
    ["Ada pushes v2 with a new README", "runs"],
  ] },
  { name: "Two branches with the same files: what the last one found counts", happens: [
    ["Ada pushes v2", "runs"],
    ["Bob pushes v2", "reused"],
    ["somebody runs v2 by hand on Ada's branch, and it fails", "runs"],
    ["Bob lands v2", "runs"],
  ] },
  { name: "A change that fails and stays off main takes nothing away from main", happens: [
    ["Ada lands v1", "runs"],
    ["Ada lands v2, and it fails", "runs"],
    ["Ada lands v1 with a new README", "reused"],
  ] },
  { name: "What passed for main counts, also when it never landed", happens: [
    ["Ada queues v2, and it never lands", "runs"],
    ["Bob pushes v2", "reused"],
    ["Bob lands v2", "reused"],
  ] },
  { name: "A run by hand always runs, and the next change on main goes by its result", happens: [
    ["Ada lands v1", "runs"],
    ["somebody runs v1 by hand on main", "runs"],
    ["Ada lands v1", "reused, in a run"],
    ["somebody runs v1 by hand on main, and it fails", "runs"],
    ["Ada lands v1 with a new README", "runs"],
  ] },
  { name: "… and so does whoever starts from there", happens: [
    ["Ada lands v1", "runs"],
    ["somebody runs v1 by hand on main, and it fails", "runs"],
    ["Bob pushes v1", "runs"],
  ] },
  { name: "A run by hand of an older version changes nothing for what lands next", happens: [
    ["Ada lands v1", "runs"],
    ["Ada lands v2", "runs"],
    ["somebody runs v1 by hand on main", "runs"],
    ["Ada lands v2 with a new README", "reused, in a run"],
  ] },
  { name: "What somebody ran by hand on main, and the queue never checked, may have shipped: it counts for no branch", happens: [
    ["Ada lands v1", "runs"],
    ["somebody runs v2 by hand on main", "runs"],
    ["Bob pushes v2", "runs"],
  ] },
  { name: "… but takes nothing away from what landed", happens: [
    ["Ada lands v1", "runs"],
    ["somebody runs v1 by hand on main", "runs"],
    ["somebody runs v2 by hand on main", "runs"],
    ["Bob pushes v1", "reused"],
  ] },
  { name: "What a run by hand passed on a branch counts everywhere", happens: [
    ["Ada pushes v2, and it fails", "runs"],
    ["somebody runs v2 by hand on Ada's branch", "runs"],
    ["Bob pushes v2", "reused"],
    ["Ada lands the very commit of v2", "reused"],
  ] },
];

// ── The next push comes while the check is still at work ────────────────────
// A check ends only where it says so. `runs` and the like: the check of what was just pushed.

type Pushed = `v${1 | 2 | 3 | 4}${"" | " with a new README"}`;
type Meanwhile =
  | `${"Ada" | "Bob"} pushes ${Pushed}` | `${Pushed} lands on main`
  | `Ada pushes ${Pushed}, and the host doesn't hear of it yet` | `the host hears of ${Pushed}`
  | `${Pushed} ${"passes" | "fails"}` | `somebody stops ${Pushed}`;
type Does = "runs" | "reused" | `waits for ${Pushed}` | `${Pushed} is stopped` | `${Pushed} runs` | `${Pushed} takes its pass`;
export type AtWork = { readonly name: string; readonly happens: ReadonlyArray<readonly [Meanwhile, ...ReadonlyArray<Does>]>;
  /** The check never ran before, so nobody knows what it reads. */ readonly firstTime?: true };

export const atWork: ReadonlyArray<AtWork> = [
  { name: "Each push stops the check of the one before, when it changes what that one reads", happens: [
    ["Ada pushes v2", "runs"],
    ["Ada pushes v3", "v2 is stopped", "runs"],
    ["Ada pushes v4", "v3 is stopped", "runs"],
    ["v4 passes"],
  ] },
  { name: "A push that changes something else stops nothing, and takes the pass once it is there", happens: [
    ["Ada pushes v2", "runs"],
    ["Ada pushes v2 with a new README", "waits for v2"],
    ["v2 passes", "v2 with a new README takes its pass"],
  ] },
  { name: "… but a failure isn't taken: it runs itself", happens: [
    ["Ada pushes v2", "runs"],
    ["Ada pushes v2 with a new README", "waits for v2"],
    ["v2 fails", "v2 with a new README runs"],
  ] },
  { name: "… and so it does when somebody stops the first one", happens: [
    ["Ada pushes v2", "runs"],
    ["Ada pushes v2 with a new README", "waits for v2"],
    ["somebody stops v2", "v2 with a new README runs"],
  ] },
  { name: "A third push that changes what it reads stops both", happens: [
    ["Ada pushes v2", "runs"],
    ["Ada pushes v2 with a new README", "waits for v2"],
    ["Ada pushes v3", "v2 is stopped", "v2 with a new README is stopped", "runs"],
    ["v3 passes"],
  ] },
  { name: "A check that was stopped takes nothing away from the pass before it", happens: [
    ["Ada pushes v2", "runs"],
    ["v2 passes"],
    ["Ada pushes v3", "runs"],
    ["somebody stops v3"],
    ["Ada pushes v2 with a new README", "reused"],
  ] },
  { name: "While nobody knows what the check reads, any push stops it", firstTime: true, happens: [
    ["Ada pushes v2", "runs"],
    ["Ada pushes v2 with a new README", "v2 is stopped", "runs"],
  ] },
  { name: "The host hears of an older push last: that one is stopped, not the newer one", happens: [
    ["Ada pushes v2, and the host doesn't hear of it yet"],
    ["Ada pushes v3", "runs"],
    ["the host hears of v2", "v2 is stopped"],
    ["v3 passes"],
  ] },
  { name: "Bob's push never stops Ada's check", happens: [
    ["Ada pushes v2", "runs"],
    ["Bob pushes v3", "runs"],
    ["v2 passes"],
  ] },
  { name: "On main nothing is ever stopped", happens: [
    ["v2 lands on main", "runs"],
    ["v3 lands on main", "runs"],
    ["v2 passes"],
    ["v3 passes"],
  ] },
];

// ── A run says that its steps passed. Which later run takes its word for it? ──

export const whoseWord: Readonly<Record<string, ReadonlyArray<string>>> = {
  "the queue's run of a commit": ["main's run of that commit, once it landed"],
  "staging's queue's run of a commit": [],   // staging may ask for less than main
  "the queue's run of another commit, changed to name this one": [],
  "a run of a branch": [],
  "main's own run": [],
  "a run by hand": [],
};
