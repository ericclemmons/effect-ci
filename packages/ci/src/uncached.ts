import type { EndedStep } from "./plan-checks.ts"

/** Marks a command the runtime itself runs every time: an install, or a wrapper around a cached run. */
export const uncached: unique symbol = Symbol("effect-ci/uncached")

/** The operator secrets a host grants one command (names only): a host gives a command no other. */
export const grantedSecrets: unique symbol = Symbol("effect-ci/grantedSecrets")

/** What a command a host program runs printed, once it passed: a host reads its own commands' words there. */
export const commandPrinted: unique symbol = Symbol("effect-ci/commandPrinted")

/** What a host tells the check a command runs: what the run was asked for, the steps that ended, and those whose text it takes, by the host's step that ran each. */
export const runSoFar: unique symbol = Symbol("effect-ci/runSoFar")
export interface RunSoFar {
  readonly goals: ReadonlyArray<string>
  readonly ended: ReadonlyArray<EndedStep>
  readonly takes: ReadonlyArray<{ readonly id: string; readonly from: string }>
}
