/** Marks a command the runtime itself runs every time: an install, or a wrapper around a cached run. */
export const uncached: unique symbol = Symbol("effect-ci/uncached")

/** The operator secrets a host grants one command (names only): a host gives a command no other. */
export const grantedSecrets: unique symbol = Symbol("effect-ci/grantedSecrets")

/** The command a host program runs right before this one, in the same launch where the executor can: a check's install. */
export const before: unique symbol = Symbol("effect-ci/before")

/** What a command a host program runs printed, once it passed: a host reads its own commands' words there. */
export const commandPrinted: unique symbol = Symbol("effect-ci/commandPrinted")
