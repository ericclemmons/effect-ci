import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"

const branchName = /^[A-Za-z0-9][\w./-]*$/

const namesOf = (asks: string, branches: ReadonlyArray<string>) => {
  if (!branches.length || !branches.every((branch) => branchName.test(branch))) throw new Error(`${asks}: branches are names such as "main" and "staging", not ${JSON.stringify(branches)}`)
  return branches
}

/** What a merge queue does, for each of its `branches`. */
export interface MergeQueueSettings {
  /** The branches whose pushes wait in line. Default: the repository's default branch. The `ci.ts` that branch is at decides for all of them. */
  readonly branches?: ReadonlyArray<string>
  /** How many run their checks at once, each on top of those ahead of it. Default 8. With 1, each waits until the one ahead has landed. */
  readonly concurrency?: number
  /** What a failure does to those behind it: they are checked again without it (`"continue"`, the default), or refused too (`"stop"`). */
  readonly afterFailure?: "continue" | "stop"
}

/** The queue that a layer of `CI.mergeQueue` provides. */
export const MergeQueue = Context.Reference<MergeQueueSettings | undefined>("@effect-ci/MergeQueue", { defaultValue: () => undefined })

/** A layer that tells a host something about the whole workflow. The others `CI.provide` takes are notifiers. */
export type SettingLayer = Layer.Layer<never>
const settings = new WeakSet<object>()
export const isSetting = (layer: object): layer is SettingLayer => settings.has(layer)

/**
 * A push to `main` waits in line, on top of what is ahead of it, and lands once its `MergeQueue` checks pass:
 *
 *     export default CI.on(["Push", "MergeQueue"], checks).pipe(CI.provide(CI.mergeQueue()))
 *
 * Without it a push lands at once, and its `Push` checks run after it.
 */
export const mergeQueue = (given: MergeQueueSettings = {}): SettingLayer => {
  const { branches, concurrency } = given
  if (branches) namesOf("CI.mergeQueue", branches)
  if (concurrency !== undefined && !(Number.isInteger(concurrency) && concurrency >= 1 && concurrency <= 16)) throw new Error(`CI.mergeQueue: concurrency is a whole number from 1 to 16, not ${concurrency}`)
  const layer = Layer.succeed(MergeQueue, given)
  settings.add(layer)
  return layer
}

/** The branches that a layer of `CI.protect` provides. */
export const Protect = Context.Reference<ReadonlyArray<string> | undefined>("@effect-ci/Protect", { defaultValue: () => undefined })

/**
 * Nobody deletes or force-pushes these branches, and a push that conflicts with one is refused. A push lands at once, and its checks run after it:
 *
 *     export default CI.on(["Push"], checks).pipe(CI.provide(CI.protect({ branches: ["staging"] })))
 *
 * The default branch is protected without it, and so is every branch with a `CI.mergeQueue`.
 */
export const protect = ({ branches }: { readonly branches: ReadonlyArray<string> }): SettingLayer => {
  const layer = Layer.succeed(Protect, namesOf("CI.protect", branches))
  settings.add(layer)
  return layer
}

const layersGiven = new WeakMap<object, ReadonlyArray<SettingLayer>>()
export const giveSettings = (workflow: object, layers: ReadonlyArray<SettingLayer>) => { layersGiven.set(workflow, layers) }
export const settingsOf = (workflow: object): ReadonlyArray<SettingLayer> => layersGiven.get(workflow) ?? []
/** The queues a workflow was given with `CI.provide`, in order: for a branch in several, the last one counts. */
export const queuesOf = (workflow: object): ReadonlyArray<MergeQueueSettings> =>
  settingsOf(workflow).flatMap((layer) => Effect.runSync(MergeQueue.pipe(Effect.provide(layer))) ?? [])
/** The branches that a workflow names in `CI.protect` or in a queue. The default branch is protected without a name. */
export const protectedOf = (workflow: object): ReadonlyArray<string> => [...new Set([...queuesOf(workflow).flatMap(({ branches }) => branches ?? []),
  ...settingsOf(workflow).flatMap((layer) => Effect.runSync(Protect.pipe(Effect.provide(layer))) ?? [])])]
/** The queue of `branch`, if it has one. */
export const queueOf = (queues: ReadonlyArray<MergeQueueSettings>, branch: string, defaultBranch: string): MergeQueueSettings | undefined =>
  queues.filter(({ branches }) => branches ? branches.includes(branch) : branch === defaultBranch).at(-1)
