// Who must say yes, and to exactly what: the scenes. People own this folder.
//
// Not in here: who may answer (src/run-answer-runtime.test.ts), how a question reaches people and what it looks like, two deploys
// that ask at the same time, a host that is updated while it waits, and questions that npm's own 2FA answers.

// ── One push that asks ──────────────────────────────────────────────────────

type Happens =
  | "the commit lands"
  | "yes" | "no"                 // somebody answers the question that is open
  | "something unclear"          // somebody answers "maybe"
  | "an hour goes by" | "7 days go by"
  | "its machine is lost"        // the one that asked, with everything it had done
  | "a newer commit lands";
type Then = `it asks: ${string}` | "the preview goes online" | "the app goes online" | "the preview is taken down" | "it is green" | "it is red";
export type Scene = {
  readonly name: string;
  /** Which step asks what, in this order. The last one then ships the app. */
  readonly asks: ReadonlyArray<readonly [step: string, question: string]>;
  /** Before it asks anything, it puts a preview online, and says how to take that down again. */
  readonly preview?: true;
  readonly happens: ReadonlyArray<readonly [Happens, ...ReadonlyArray<Then>]>;
};

export const scenes: ReadonlyArray<Scene> = [
  { name: "A yes ships it", asks: [["deploy", "Ship it?"]], happens: [
    ["the commit lands", "it asks: Ship it?"],
    ["yes", "the app goes online", "it is green"],
  ] },
  { name: "A no ships nothing", asks: [["deploy", "Ship it?"]], happens: [
    ["the commit lands", "it asks: Ship it?"],
    ["no", "it is red"],
  ] },
  { name: "Nobody answers: nothing ships", asks: [["deploy", "Ship it?"]], happens: [
    ["the commit lands", "it asks: Ship it?"],
    ["7 days go by", "it is red"],
  ] },
  { name: "A late yes counts like a quick one", asks: [["deploy", "Ship it?"]], happens: [
    ["the commit lands", "it asks: Ship it?"],
    ["an hour goes by"],
    ["yes", "the app goes online", "it is green"],
  ] },
  { name: "An unclear answer is no yes", asks: [["deploy", "Ship it?"]], happens: [
    ["the commit lands", "it asks: Ship it?"],
    ["something unclear"],
    ["7 days go by", "it is red"],
  ] },
  { name: "… and no no: the question still waits for a clear one", asks: [["deploy", "Ship it?"]], happens: [
    ["the commit lands", "it asks: Ship it?"],
    ["something unclear"],
    ["yes", "the app goes online", "it is green"],
  ] },
  { name: "Two questions: each is asked once", asks: [["deploy", "Ship it?"], ["deploy", "Tell the customers?"]], happens: [
    ["the commit lands", "it asks: Ship it?"],
    ["yes", "it asks: Tell the customers?"],
    ["yes", "the app goes online", "it is green"],
  ] },
  { name: "A yes to the first question is none to the second", asks: [["deploy", "Ship it?"], ["deploy", "Tell the customers?"]], happens: [
    ["the commit lands", "it asks: Ship it?"],
    ["yes", "it asks: Tell the customers?"],
    ["no", "it is red"],
  ] },
  { name: "The same question twice is two questions", asks: [["deploy", "Ship to the next region?"], ["deploy", "Ship to the next region?"]], happens: [
    ["the commit lands", "it asks: Ship to the next region?"],
    ["yes", "it asks: Ship to the next region?"],
    ["no", "it is red"],
  ] },
  { name: "Two steps ask: each question gets its own answer", asks: [["migrate", "Change the database?"], ["deploy", "Ship it?"]], happens: [
    ["the commit lands", "it asks: Change the database?"],
    ["yes", "it asks: Ship it?"],
    ["yes", "the app goes online", "it is green"],
  ] },
  { name: "… also when a question has the name of a step that got its yes", asks: [["migrate", "Change the database?"], ["deploy", "Migrate?"]], happens: [
    ["the commit lands", "it asks: Change the database?"],
    ["yes", "it asks: Migrate?"],
    ["no", "it is red"],
  ] },
  { name: "The machine that asked is lost: a yes to it ships nothing, and somebody is asked again", asks: [["deploy", "Ship it?"]], happens: [
    ["the commit lands", "it asks: Ship it?"],
    ["its machine is lost"],
    ["yes", "it asks: Ship it?"],
    ["7 days go by", "it is red"],
  ] },
  { name: "… and the new yes counts", asks: [["deploy", "Ship it?"]], happens: [
    ["the commit lands", "it asks: Ship it?"],
    ["its machine is lost"],
    ["yes", "it asks: Ship it?"],
    ["yes", "the app goes online", "it is green"],
  ] },
  { name: "Three machines lost in a row: it gives up, and nothing ships", asks: [["deploy", "Ship it?"]], happens: [
    ["the commit lands", "it asks: Ship it?"],
    ["its machine is lost"],
    ["yes", "it asks: Ship it?"],
    ["its machine is lost"],
    ["yes", "it asks: Ship it?"],
    ["its machine is lost"],
    ["yes", "it is red"],
  ] },
  { name: "What went online before the question doesn't go out again after the yes", asks: [["deploy", "Ship it?"]], preview: true, happens: [
    ["the commit lands", "the preview goes online", "it asks: Ship it?"],
    ["yes", "the app goes online", "it is green"],
  ] },
  { name: "A no takes it down", asks: [["deploy", "Ship it?"]], preview: true, happens: [
    ["the commit lands", "the preview goes online", "it asks: Ship it?"],
    ["no", "the preview is taken down", "it is red"],
  ] },
  { name: "… but never after a newer commit landed: what is online may be that one's", asks: [["deploy", "Ship it?"]], preview: true, happens: [
    ["the commit lands", "the preview goes online", "it asks: Ship it?"],
    ["a newer commit lands"],
    ["no", "it is red"],
  ] },
];

// ── After a yes: is somebody asked again? ───────────────────────────────────
// A yes counts again only while nothing new would ship. The project asks "Ship it?", ships app.txt, and then runs a smoke test that
// reads smoke.txt. Nothing reads README.md. Each case is played on a host and with `ci run` on a laptop, and twice on each: the
// question stands before the deploy, or in it.

type Again = {
  /** What is different since the yes. Nothing: an empty commit. */
  readonly changed: ReadonlyArray<"app.txt" | "smoke.txt" | "README.md" | "a file Git ignores" | "a file the deploy's code reads"
    | "what is built before the question" | "what ci.ts says" | "the question" | "the deploy's secret" | "the account it deploys to" | "effect-ci's version">;
  /** When that yes was no ordinary one that shipped. */
  readonly theYes?: "was a no" | "came on another branch" | "came for a commit that never landed" | "came in a scheduled run" | "let a deploy go that failed";
  /** Another push in between, with other files in app.txt. Then the first ones are back. */
  readonly between?: "a yes" | "a no" | "no answer";
  readonly run?: "is forced" | "is another one of the same commit" | "is the merge queue's";
  /** Can't be traced: nobody can tell which files it reads. */
  readonly deploy?: "can't be traced" | "always runs";
  /** Where it is played, when not everywhere: elsewhere it can't happen, or the answer is another one. */
  readonly only?: Partial<{ readonly on: "a host" | "a laptop"; readonly asks: "before the deploy" | "in the deploy" }>;
};

export const goesOnUnasked: Readonly<Record<string, Again>> = {
  "An empty commit": { changed: [] },
  "The same commit": { changed: [], run: "is another one of the same commit" },
  "A file that nothing after the question reads": { changed: ["README.md"] },
  "An empty commit, and the deploy can't be traced": { changed: [], deploy: "can't be traced", only: { asks: "before the deploy" } },
  "An empty commit, and the deploy always runs": { changed: [], deploy: "always runs", only: { on: "a host", asks: "before the deploy" } },
  "The deploy failed: the same files are tried again": { changed: [], theYes: "let a deploy go that failed", only: { asks: "before the deploy" } },
};

export const asksAgain: Readonly<Record<string, Again>> = {
  "What the deploy ships": { changed: ["app.txt"] },
  "What only a later step reads": { changed: ["smoke.txt"] },
  "What the deploy's own code reads": { changed: ["a file the deploy's code reads"] },
  "What is built before the question": { changed: ["what is built before the question"], only: { asks: "in the deploy" } },
  "What the deploy ships, though Git ignores it": { changed: ["a file Git ignores"], only: { on: "a laptop" } },
  "The question says something else": { changed: ["the question"] },
  "Anything in ci.ts": { changed: ["what ci.ts says"], only: { on: "a laptop" } },
  "Any file, when the deploy can't be traced": { changed: ["README.md"], deploy: "can't be traced" },
  "Any file, when the deploy always runs": { changed: ["README.md"], deploy: "always runs", only: { on: "a host", asks: "before the deploy" } },
  "Any file, when the deploy failed": { changed: ["README.md"], theYes: "let a deploy go that failed" },
  "An empty commit, when the deploy asked itself and then failed": { changed: [], theYes: "let a deploy go that failed", only: { on: "a host", asks: "in the deploy" } },
  "Something else shipped in between": { changed: [], between: "a yes" },
  "Somebody said no in between": { changed: [], between: "a no", only: { on: "a host" } },
  "Nobody answered in between": { changed: [], between: "no answer", only: { on: "a host" } },
  "The yes was a no": { changed: [], theYes: "was a no", run: "is another one of the same commit" },
  "The run is forced": { changed: [], run: "is forced" },
  "The commit is in the merge queue": { changed: [], run: "is the merge queue's", only: { on: "a host" } },
  "The yes came on another branch, where nothing ships": { changed: [], theYes: "came on another branch", only: { asks: "before the deploy" } },
  "The yes came for a commit that never landed": { changed: [], theYes: "came for a commit that never landed", only: { on: "a host" } },
  "The yes came in a scheduled run": { changed: [], theYes: "came in a scheduled run", only: { on: "a host" } },
  "The deploy's secret": { changed: ["the deploy's secret"], only: { on: "a host" } },
  "The account it deploys to": { changed: ["the account it deploys to"] },
  "Another version of effect-ci": { changed: ["effect-ci's version"], only: { on: "a host" } },
};
