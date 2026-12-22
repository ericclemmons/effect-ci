/**
 * Which steps of a run were given a workspace: by a step they yielded, or by a checkout or restore of their own.
 * A step that uses one it was never given captured it from outside, so nothing says it needs it.
 */
interface Given {
  /** Who holds each workspace a checkout or restore of this run made. Any other says nothing: a constant is anyone's. */
  readonly holders: WeakMap<object, Set<string>>
  /** Who gave a workspace to whom, by the step that got it. Several may give the very same one. */
  readonly givers: WeakMap<object, Map<string, Set<string>>>
  /** Steps given an object, which may hold a workspace inside. */
  readonly unsure: Set<string>
}
const runs = new WeakMap<object, Given>()
const givenIn = (run: object): Given => {
  const known = runs.get(run) ?? { holders: new WeakMap(), givers: new WeakMap(), unsure: new Set() }
  runs.set(run, known)
  return known
}

/** The workspace each one was made from: a folder of it, or a later revision. */
const parents = new WeakMap<object, object>()
const originOf = (workspace: object): object => {
  let origin = workspace
  for (let parent = parents.get(origin); parent; parent = parents.get(origin)) origin = parent
  return origin
}

/** `made` is the same workspace as `from`, for whoever holds either. */
export const sameWorkspace = <W extends object>(made: W, from: object): W => {
  parents.set(made, from)
  return made
}

const giveFrom = (run: object, stepId: string, workspace: object, giver: string): void => {
  const { givers } = givenIn(run)
  const known = givers.get(workspace) ?? new Map<string, Set<string>>()
  givers.set(workspace, known.set(stepId, (known.get(stepId) ?? new Set()).add(giver)))
}

/** The step's own checkout or restore made it. `giver`: the code of a restore; a checkout needs none. */
export const madeWorkspace = (run: object, stepId: string, workspace: object, giver?: string): void => {
  const { holders } = givenIn(run), origin = originOf(workspace)
  holders.set(origin, (holders.get(origin) ?? new Set()).add(stepId))
  if (giver) giveFrom(run, stepId, workspace, giver)
}

/** The step got the workspace from another. `giver`: that step, unless it did nothing but check out. */
export const giveWorkspace = (run: object, stepId: string, workspace: object, giver?: string): void => {
  givenIn(run).holders.get(originOf(workspace))?.add(stepId)
  if (giver) giveFrom(run, stepId, workspace, giver)
}

/** The step got an object: what it takes out of it isn't seen. */
export const giveObject = (run: object, stepId: string): void => { givenIn(run).unsure.add(stepId) }

/** Whether the step captured the workspace. False when that isn't certain. */
export const captured = (run: object, stepId: string, workspace: object): boolean => {
  const { holders, unsure } = givenIn(run), known = holders.get(originOf(workspace))
  return known !== undefined && !known.has(stepId) && !unsure.has(stepId)
}

/** Where a captured workspace came from: who gave it (nobody: a checkout), and the workspace they gave, which it may be a folder of. */
export const cameFrom = <W extends object>(run: object, workspace: W): { readonly from: ReadonlyArray<string>; readonly given: W } => {
  const { givers } = givenIn(run)
  let given: object = workspace
  for (;;) {
    const known = givers.get(given)
    // What the workflow got is what a step in it can capture; else the step around it got it.
    const from = known?.get("$workflow") ?? [...known?.values() ?? []].at(-1)
    if (from) return { from: [...from], given: given as W }
    const parent = parents.get(given)
    if (!parent) return { from: [], given: given as W }
    given = parent
  }
}
