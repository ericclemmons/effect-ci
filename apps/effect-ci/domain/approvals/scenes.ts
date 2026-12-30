// Who must say yes, and to exactly what: the scenes. People own this folder; the words and the rules are in approvals.ts.
// `when` somebody does something, `then` this follows. What isn't said doesn't happen: nothing else is asked, goes online or is taken down.
import type { Aggregate } from "@alchemy.run/domain";
import { Story, type StepOf, type WhenStep } from "@alchemy.run/domain/Story";
import { Answer, Asked, LandANewerCommit, LandCommit, LetTimePass, LoseTheMachine, Push, TakenDown, TurnedGreen, TurnedRed, WentOnline } from "./approvals.ts";

const { when, then } = Story, push = Push.ref("push");
const [shipIt, tellThem, nextRegion, changeIt, migrate] = ["Ship it?", "Tell the customers?", "Ship to the next region?", "Change the database?", "Migrate?"];
export type Command = Aggregate.CommandOf<typeof Push>;
export interface Scene { readonly name: string; readonly steps: ReadonlyArray<WhenStep<Command> | StepOf<"Then">> }
const scene = (name: string, ...steps: Scene["steps"]): Scene => ({ name, steps });

/** One push that asks. The last step that asks ships the app. */
export const scenes = [
  scene("A yes ships it",
    when(new LandCommit({ asks: [{ step: "deploy", question: shipIt }] })),
    then(push, new Asked({ question: shipIt })),
    when(new Answer({ says: "yes" })),
    then(push, new WentOnline({ what: "the app" }), new TurnedGreen()),
  ),
  scene("A no ships nothing",
    when(new LandCommit({ asks: [{ step: "deploy", question: shipIt }] })),
    then(push, new Asked({ question: shipIt })),
    when(new Answer({ says: "no" })),
    then(push, new TurnedRed()),
  ),
  scene("Nobody answers: nothing ships",
    when(new LandCommit({ asks: [{ step: "deploy", question: shipIt }] })),
    then(push, new Asked({ question: shipIt })),
    when(new LetTimePass({ time: "7 days" })),
    then(push, new TurnedRed()),
  ),
  scene("A late yes counts like a quick one",
    when(new LandCommit({ asks: [{ step: "deploy", question: shipIt }] })),
    then(push, new Asked({ question: shipIt })),
    when(new LetTimePass({ time: "an hour" })),
    when(new Answer({ says: "yes" })),
    then(push, new WentOnline({ what: "the app" }), new TurnedGreen()),
  ),
  scene("An unclear answer is no yes",
    when(new LandCommit({ asks: [{ step: "deploy", question: shipIt }] })),
    then(push, new Asked({ question: shipIt })),
    when(new Answer({ says: "something unclear" })),
    when(new LetTimePass({ time: "7 days" })),
    then(push, new TurnedRed()),
  ),
  scene("… and no no: the question still waits for a clear one",
    when(new LandCommit({ asks: [{ step: "deploy", question: shipIt }] })),
    then(push, new Asked({ question: shipIt })),
    when(new Answer({ says: "something unclear" })),
    when(new Answer({ says: "yes" })),
    then(push, new WentOnline({ what: "the app" }), new TurnedGreen()),
  ),

  // ── More than one question ───────────────────────────────────────────────────
  scene("Two questions: each is asked once",
    when(new LandCommit({ asks: [{ step: "deploy", question: shipIt }, { step: "deploy", question: tellThem }] })),
    then(push, new Asked({ question: shipIt })),
    when(new Answer({ says: "yes" })),
    then(push, new Asked({ question: tellThem })),
    when(new Answer({ says: "yes" })),
    then(push, new WentOnline({ what: "the app" }), new TurnedGreen()),
  ),
  scene("A yes to the first question is none to the second",
    when(new LandCommit({ asks: [{ step: "deploy", question: shipIt }, { step: "deploy", question: tellThem }] })),
    then(push, new Asked({ question: shipIt })),
    when(new Answer({ says: "yes" })),
    then(push, new Asked({ question: tellThem })),
    when(new Answer({ says: "no" })),
    then(push, new TurnedRed()),
  ),
  scene("The same question twice is two questions",
    when(new LandCommit({ asks: [{ step: "deploy", question: nextRegion }, { step: "deploy", question: nextRegion }] })),
    then(push, new Asked({ question: nextRegion })),
    when(new Answer({ says: "yes" })),
    then(push, new Asked({ question: nextRegion })),
    when(new Answer({ says: "no" })),
    then(push, new TurnedRed()),
  ),
  scene("Two steps ask: each question gets its own answer",
    when(new LandCommit({ asks: [{ step: "migrate", question: changeIt }, { step: "deploy", question: shipIt }] })),
    then(push, new Asked({ question: changeIt })),
    when(new Answer({ says: "yes" })),
    then(push, new Asked({ question: shipIt })),
    when(new Answer({ says: "yes" })),
    then(push, new WentOnline({ what: "the app" }), new TurnedGreen()),
  ),
  scene("… also when a question has the name of a step that got its yes",
    when(new LandCommit({ asks: [{ step: "migrate", question: changeIt }, { step: "deploy", question: migrate }] })),
    then(push, new Asked({ question: changeIt })),
    when(new Answer({ says: "yes" })),
    then(push, new Asked({ question: migrate })),
    when(new Answer({ says: "no" })),
    then(push, new TurnedRed()),
  ),

  // ── Its machine is lost ──────────────────────────────────────────────────────
  scene("The machine that asked is lost: a yes to it ships nothing, and somebody is asked again",
    when(new LandCommit({ asks: [{ step: "deploy", question: shipIt }] })),
    then(push, new Asked({ question: shipIt })),
    when(new LoseTheMachine()),
    when(new Answer({ says: "yes" })),
    then(push, new Asked({ question: shipIt })),
    when(new LetTimePass({ time: "7 days" })),
    then(push, new TurnedRed()),
  ),
  scene("… and the new yes counts",
    when(new LandCommit({ asks: [{ step: "deploy", question: shipIt }] })),
    then(push, new Asked({ question: shipIt })),
    when(new LoseTheMachine()),
    when(new Answer({ says: "yes" })),
    then(push, new Asked({ question: shipIt })),
    when(new Answer({ says: "yes" })),
    then(push, new WentOnline({ what: "the app" }), new TurnedGreen()),
  ),
  scene("Three machines lost in a row: it gives up, and nothing ships",
    when(new LandCommit({ asks: [{ step: "deploy", question: shipIt }] })),
    then(push, new Asked({ question: shipIt })),
    when(new LoseTheMachine()),
    when(new Answer({ says: "yes" })),
    then(push, new Asked({ question: shipIt })),
    when(new LoseTheMachine()),
    when(new Answer({ says: "yes" })),
    then(push, new Asked({ question: shipIt })),
    when(new LoseTheMachine()),
    when(new Answer({ says: "yes" })),
    then(push, new TurnedRed()),
  ),

  // ── Something is online before the question ──────────────────────────────────
  scene("What went online before the question doesn't go out again after the yes",
    when(new LandCommit({ asks: [{ step: "deploy", question: shipIt }], preview: true })),
    then(push, new WentOnline({ what: "the preview" }), new Asked({ question: shipIt })),
    when(new Answer({ says: "yes" })),
    then(push, new WentOnline({ what: "the app" }), new TurnedGreen()),
  ),
  scene("A no takes it down",
    when(new LandCommit({ asks: [{ step: "deploy", question: shipIt }], preview: true })),
    then(push, new WentOnline({ what: "the preview" }), new Asked({ question: shipIt })),
    when(new Answer({ says: "no" })),
    then(push, new TakenDown({ what: "the preview" }), new TurnedRed()),
  ),
  scene("… but never after a newer commit landed: what is online may be that one's",
    when(new LandCommit({ asks: [{ step: "deploy", question: shipIt }], preview: true })),
    then(push, new WentOnline({ what: "the preview" }), new Asked({ question: shipIt })),
    when(new LandANewerCommit()),
    when(new Answer({ says: "no" })),
    then(push, new TurnedRed()),
  ),
] satisfies ReadonlyArray<Scene>;

// ── After a yes: is somebody asked again? ───────────────────────────────────
// A yes counts again only while nothing new would ship. The project asks "Ship it?", ships app.txt, and then runs a smoke test that
// reads smoke.txt. Nothing reads README.md. Each case is played on a host and with `ci run` on a laptop, and twice on each: the
// question stands before the deploy, or in it.

export type Again = {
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

export const goesOnUnasked = {
  "An empty commit": { changed: [] },
  "The same commit": { changed: [], run: "is another one of the same commit" },
  "A file that nothing after the question reads": { changed: ["README.md"] },
  "An empty commit, and the deploy can't be traced": { changed: [], deploy: "can't be traced", only: { asks: "before the deploy" } },
  "An empty commit, and the deploy always runs": { changed: [], deploy: "always runs", only: { on: "a host", asks: "before the deploy" } },
  "The deploy failed: the same files are tried again": { changed: [], theYes: "let a deploy go that failed", only: { asks: "before the deploy" } },
} satisfies Readonly<Record<string, Again>>;

export const asksAgain = {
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
} satisfies Readonly<Record<string, Again>>;
