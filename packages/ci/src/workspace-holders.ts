/**
 * Which steps were given a workspace: by a step they yielded, or by a checkout or restore of their own.
 * A step that uses one it was never given captured it from outside, so nothing says it needs it.
 */

/** One entry for a workspace and every one made from it (a folder of it, a later revision). */
const holders = new WeakMap<object, Set<string>>()
/** Steps that were given a value which may hold a workspace inside, by run. */
const unsure = new WeakMap<object, Set<string>>()

const holdersOf = (workspace: object): Set<string> => {
  const known = holders.get(workspace) ?? new Set<string>()
  holders.set(workspace, known)
  return known
}

export const giveWorkspace = (stepId: string, workspace: object): void => { holdersOf(workspace).add(stepId) }

/** `made` is the same workspace as `from`, for whoever holds either. */
export const sameWorkspace = <W extends object>(made: W, from: object): W => {
  holders.set(made, holdersOf(from))
  return made
}

/** The step got an object: what it takes out of it isn't seen. */
export const giveObject = (run: object, stepId: string): void => { unsure.set(run, (unsure.get(run) ?? new Set()).add(stepId)) }

/** Whether the step captured the workspace. False when that isn't certain. */
export const captured = (run: object, stepId: string, workspace: object): boolean => {
  const known = holders.get(workspace)
  return known !== undefined && known.size > 0 && !known.has(stepId) && unsure.get(run)?.has(stepId) !== true
}
