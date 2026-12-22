/** Git data that names the commit: a ref, HEAD where it is detached, which a host names `.git/commit`, where a
 * shallow checkout ends, or its objects: which ones there are differs too. */
export const namesCommit = (path: string) => /^\.git\/(common\/)?(refs(\/|$)|packed-refs$|logs\/|commit$|shallow$|objects(\/|$)|(FETCH|ORIG)_HEAD$)/.test(path)

/**
 * What a check may ask Git without its answer counting as "the commit": the question's name, and Git's arguments,
 * exactly. Any other question, a variable that steers Git, or another program reading the same files counts as a
 * read of the commit.
 */
export const gitQuestions = {
  "its origin": ["config", "--get", "remote.origin.url"],
  "its branch": ["rev-parse", "--abbrev-ref", "HEAD"],
} as const satisfies Readonly<Record<string, ReadonlyArray<string>>>
/** Git's answers, by question. */
export type GitAnswers = Readonly<Partial<Record<keyof typeof gitQuestions, string>>>
