// Which branch is protected: the first push to a repository decides it, for good. People own this folder.
// Nobody deletes it or rewrites what is on it. More branches are kept like it when main's ci.ts says so: `whatAPushMayDo`.
// "a guess": the push says so, and that it can't be changed later.

/** `git push` knows only what it brings. */
export const withGit: ReadonlyArray<{ readonly pushes: ReadonlyArray<string>; readonly protects: string; readonly guess?: true }> = [
  { pushes: ["main"], protects: "main" },
  { pushes: ["master"], protects: "master" },
  { pushes: ["feature"], protects: "main", guess: true },
  { pushes: ["feature", "main", "master"], protects: "main" },
  { pushes: ["feature", "master"], protects: "master" },
  { pushes: ["feature", "another"], protects: "main", guess: true },
  { pushes: ["a tag"], protects: "main", guess: true },
];

type Origin =
  | "can't be reached" | "asks for a password"
  | "has nothing on develop yet"             // it calls develop its default branch
  | "is this host"                           // the project has no other home
  | { readonly says: string };               // its default branch
/** `ci push` also asks the project: its origin first, then what the clone remembers of it, then its own branches. */
export const withCi: ReadonlyArray<{ readonly pushes: string; readonly origin?: Origin; readonly cloneSays?: string; readonly has?: string; readonly protects: string; readonly guess?: true }> = [
  { pushes: "feature", has: "main", protects: "main" },
  { pushes: "feature", has: "master", protects: "master" },
  { pushes: "feature", origin: { says: "master" }, protects: "master" },
  { pushes: "feature", origin: { says: "trunk" }, protects: "trunk" },
  { pushes: "feature", origin: { says: "release@2" }, protects: "main", guess: true }, // no repository can protect that name
  { pushes: "main", origin: "is this host", protects: "main" },
  // The clone is from before master became main.
  { pushes: "main", origin: { says: "main" }, cloneSays: "master", protects: "main" },
  { pushes: "main", origin: { says: "main" }, cloneSays: "a branch that is gone", protects: "main" },
  { pushes: "main", origin: "can't be reached", cloneSays: "master", protects: "main", guess: true },
  { pushes: "feature", origin: "can't be reached", cloneSays: "develop", protects: "develop", guess: true },
  { pushes: "main", origin: "can't be reached", cloneSays: "develop", protects: "main", guess: true },
  { pushes: "feature", origin: "asks for a password", cloneSays: "develop", protects: "develop", guess: true },
  { pushes: "main", origin: "asks for a password", cloneSays: "develop", protects: "main", guess: true },
  { pushes: "feature", origin: "has nothing on develop yet", cloneSays: "develop", protects: "develop", guess: true },
  { pushes: "main", origin: "has nothing on develop yet", cloneSays: "develop", protects: "main", guess: true },
];

// ── What a push may do, by the branch it is for ─────────────────────────────
// The ci.ts that main is at decides it for every branch, never the one that is pushed.

type May = "refused" | "taken" | "lands";
interface Row { readonly to: "main" | "staging" | "feature"; readonly keptBy?: "CI.mergeQueue" | "CI.protect"; readonly deletesIt: May; readonly forcePushesIt: May; readonly failsItsChecks: May }
export const whatAPushMayDo: ReadonlyArray<Row> = [
  { to: "main", deletesIt: "refused", forcePushesIt: "refused", failsItsChecks: "lands" },
  { to: "main", keptBy: "CI.mergeQueue", deletesIt: "refused", forcePushesIt: "refused", failsItsChecks: "refused" },
  { to: "staging", keptBy: "CI.protect", deletesIt: "refused", forcePushesIt: "refused", failsItsChecks: "lands" },
  { to: "staging", keptBy: "CI.mergeQueue", deletesIt: "refused", forcePushesIt: "refused", failsItsChecks: "refused" },
  { to: "feature", deletesIt: "taken", forcePushesIt: "taken", failsItsChecks: "taken" }, // any other branch
];
