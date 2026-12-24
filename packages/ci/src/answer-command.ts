/** A value as one word of a shell command. */
export const shellWord = (value: string) => /^[A-Za-z0-9_][\w./:@%+-]*$/.test(value) ? value : `'${value.replaceAll("'", `'\\''`)}'`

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
