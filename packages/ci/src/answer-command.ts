/** A value as one word of a shell command. */
export const shellWord = (value: string) => /^[A-Za-z0-9_][\w./:@%+-]*$/.test(value) ? value : `'${value.replaceAll("'", `'\\''`)}'`

/** Why nobody can answer a question any more that was asked under another release of the host. The run's page has a button in it. */
export const hostUpdated = "The host was updated since this was asked. Run again to be asked again."

/** Who a host names when it ends such a run while that still runs under the old release. */
export const updatedActor = "the host, as it was updated since"
/** The questions no answer counts for any more: asked under another release than the host's, and not answered then. Each step's last one: it asks
 * anew when its machine is lost. */
export const closedQuestions = <A extends { readonly stepId: string; readonly release?: string; readonly answer?: unknown }>(questions: ReadonlyArray<A>, release: string | undefined): ReadonlyArray<A> =>
  release === undefined ? [] : [...new Map(questions.map(question => [question.stepId, question])).values()].filter(question => !question.answer && question.release !== release)

/** What `ci approve` answers a waiting question by. */
export interface Asked {
  readonly commit: string
  /** Unless it is the protected branch, where `ci approve` looks first. */
  readonly branch?: string
  /** Its `questionCode` (internal.ts). */
  readonly code: string
}
/** The command that passes on a person's answer. It is there to be copied into a shell. A host's run page shows it too. */
export const answerCommand = (answer: "approve" | "reject", { commit, branch, code }: Asked): string =>
  `ci ${answer} ${commit.slice(0, 7)}.${code}${branch === undefined ? "" : ` --branch ${shellWord(branch)}`}`
