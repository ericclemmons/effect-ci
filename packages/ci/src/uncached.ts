/** Marks a command the runtime itself runs every time: an install, or a wrapper around a cached run. */
export const uncached: unique symbol = Symbol("effect-ci/uncached")
