/**
 * Which steps of a run were given a workspace: by a step they yielded, or by a checkout or restore of their own.
 * A step that uses one it was never given captured it from outside, so nothing says it needs it.
 */
interface Given {
  /** Who holds each workspace a checkout or restore of this run made. Any other says nothing: a constant is anyone's. */
  readonly holders: WeakMap<object, Set<string>>
  /** Steps given an object, which may hold a workspace inside. */
  readonly unsure: Set<string>
}
const runs = new WeakMap<object, Given>()
const givenIn = (run: object): Given => {
  const known = runs.get(run) ?? { holders: new WeakMap(), unsure: new Set() }
  runs.set(run, known)
  return known
}

/** The workspace each one was made from: a folder of it, or a later revision. */
const origins = new WeakMap<object, object>()
const originOf = (workspace: object): object => origins.get(workspace) ?? workspace

/** `made` is the same workspace as `from`, for whoever holds either. */
export const sameWorkspace = <W extends object>(made: W, from: object): W => {
  origins.set(made, originOf(from))
  return made
}

/** The step's own checkout or restore made it. */
export const madeWorkspace = (run: object, stepId: string, workspace: object): void => {
  const { holders } = givenIn(run), origin = originOf(workspace)
  holders.set(origin, (holders.get(origin) ?? new Set()).add(stepId))
}

/** The step got the workspace from another. */
export const giveWorkspace = (run: object, stepId: string, workspace: object): void => { givenIn(run).holders.get(originOf(workspace))?.add(stepId) }

/** The step got an object: what it takes out of it isn't seen. */
export const giveObject = (run: object, stepId: string): void => { givenIn(run).unsure.add(stepId) }

/** Whether the step captured the workspace. False when that isn't certain. */
export const captured = (run: object, stepId: string, workspace: object): boolean => {
  const { holders, unsure } = givenIn(run), known = holders.get(originOf(workspace))
  return known !== undefined && !known.has(stepId) && !unsure.has(stepId)
}
