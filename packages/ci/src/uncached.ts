/** Marks a command the runtime itself runs every time: an install, or a wrapper around a cached run. */
export const uncached: unique symbol = Symbol("effect-ci/uncached")

/** The operator secrets a host grants one command (names only): a host gives a command no other. */
export const grantedSecrets: unique symbol = Symbol("effect-ci/grantedSecrets")

/** What the run's questions answered (`CI.always` steps, by id), for the one command that is given it: an input of it, as a variable is. */
export const givenAnswers: unique symbol = Symbol("effect-ci/givenAnswers")

/** The command a host program runs right before this one, in the same launch where the executor can: a check's install. */
export const before: unique symbol = Symbol("effect-ci/before")

/** What a command a host program runs printed, once it passed: a host reads its own commands' words there. */
export const commandPrinted: unique symbol = Symbol("effect-ci/commandPrinted")

/** On a `Slack.layer`, and on an approval request the host asks for it: the channel. By name, as a project may load its layer from another copy. */
export const slackChannel: unique symbol = Symbol.for("effect-ci/slackChannel")

/** On an approval request: the machine that asked is kept for a while, so a quick answer goes on in it. */
export const heldApproval: unique symbol = Symbol("effect-ci/heldApproval")
export interface HeldApproval {
  /** How long it is kept for an answer. */
  readonly ms: number
  /** Whether it is still there, as it was. The handler keeps the answer: a replay doesn't ask again. */
  readonly here: () => Promise<boolean>
  /** It is gone: no answer counts any more, and the request fails. */
  readonly lost: () => void
  /** Nobody answered in time: save it and let it go, before the long wait. */
  readonly save: () => Promise<void>
}
