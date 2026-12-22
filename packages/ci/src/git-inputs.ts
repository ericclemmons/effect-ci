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
  // Only for a check that read nothing else of Git's history, and never for one that ships something: see `changesFor`.
  "its commit": ["rev-parse", "HEAD"],
} as const satisfies Readonly<Record<string, ReadonlyArray<string>>>
/** Those whose answer a record leaves empty: a host tells from the two commits whether it is the same one. */
export const answeredByHost: ReadonlyArray<string> = ["its top folder", "its files", "its commit"] satisfies ReadonlyArray<keyof typeof gitQuestions>
/** The variables that don't change an answer. */
export const harmlessVariables: ReadonlyArray<string> = ["GIT_OPTIONAL_LOCKS"]
/** Git's answers, by question. */
export type GitAnswers = Readonly<Partial<Record<keyof typeof gitQuestions, string>>>
