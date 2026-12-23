/** Git data that names the commit: a ref, or HEAD where it is detached, which a host names `.git/commit`. */
export const namesCommit = (path: string) => /^\.git\/(common\/)?(refs(\/|$)|packed-refs$|shallow$|logs\/|commit$|(FETCH|ORIG)_HEAD$)/.test(path)

/**
 * What a check may ask Git without its answer counting as "the commit": the question's name, and Git's arguments,
 * exactly. Any other question, a variable that steers Git, or another program reading the same files counts as a
 * read of the commit.
 */
export const gitQuestions = {
  "its origin": ["config", "--get", "remote.origin.url"],
  "its branch": ["rev-parse", "--abbrev-ref", "HEAD"],
  "its top folder": ["rev-parse", "--show-cdup"],
  "its files": ["rev-parse", "HEAD^{tree}"],
  // Never for a check that read more of Git's history, or one that ships something: see `changesFor`.
  "its commit": ["rev-parse", "HEAD"],
} as const satisfies Readonly<Record<string, ReadonlyArray<string>>>
/** Other ways to ask the same, as Turborepo does for its run summary and `docker build` to note the commit with the image: what each one asks, and Git's arguments, exactly. */
export const gitPhrases: ReadonlyArray<{ readonly asks: ReadonlyArray<keyof typeof gitQuestions>; readonly arguments: ReadonlyArray<string>; readonly empty?: true }> = [
  { asks: ["its commit", "its branch"], arguments: ["rev-parse", "HEAD", "--symbolic-full-name", "HEAD"] },
  // What was changed since the checkout, of which Git opens only what looks changed: `empty`, it counts so only while nothing was.
  { asks: ["its files"], arguments: ["-c", "diff.autoRefreshIndex=false", "diff", "HEAD", "--no-ext-diff", "--no-color"], empty: true },
  { asks: ["its commit"], arguments: ["show", "--format=%H", "HEAD", "--quiet", "--"] },
  { asks: ["its origin"], arguments: ["remote", "get-url", "origin"] },
  { asks: ["its branch"], arguments: ["symbolic-ref", "-q", "HEAD"] },
  { asks: ["its top folder"], arguments: ["rev-parse", "--show-toplevel"] },
  { asks: ["its top folder"], arguments: ["rev-parse", "--is-inside-work-tree"] },
]
/** The settings (`-c`) before a question that don't change its answer. `docker build` gives both. */
export const harmlessSettings: ReadonlyArray<string> = ["protocol.file.allow=user", "log.showSignature=false"]
/** Those whose answer a record leaves empty: a host tells from the two commits whether it is the same one. */
export const answeredByHost: ReadonlyArray<string> = ["its top folder", "its files", "its commit"] satisfies ReadonlyArray<keyof typeof gitQuestions>
/** The variables that don't change an answer: the last two are for a remote's, and no question asks one. */
export const harmlessVariables: ReadonlyArray<string> = ["GIT_OPTIONAL_LOCKS", "GIT_TERMINAL_PROMPT", "GIT_SSH_COMMAND"]
/** Git's answers, by question. */
export type GitAnswers = Readonly<Partial<Record<keyof typeof gitQuestions | typeof nothingMore, string>>>
/** Not a question: with it, the check read nothing of Git's history beyond its questions. A commit's name leads to its message and author. */
export const nothingMore = "nothing more"
/** The variables that hold the commit's name. */
export const commitVariables: ReadonlyArray<string> = ["EFFECT_CI_REVISION", "GITHUB_SHA"]
