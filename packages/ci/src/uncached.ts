/** Marks a command the runtime itself runs every time: an install, or a wrapper around a cached run. */
export const uncached: unique symbol = Symbol("effect-ci/uncached")

/** The operator secrets a host grants one command (names only): a host gives a command no other. */
export const grantedSecrets: unique symbol = Symbol("effect-ci/grantedSecrets")
