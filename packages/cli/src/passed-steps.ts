// A hosted run that waits for a yes stops, and starts again once it has it. Its steps that passed don't run again (a deploy
// before the question would go out twice): what they returned waits in the workspace, for that run only.
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import * as CI from "@effect-ci/ci"
import * as CIInternal from "@effect-ci/ci/internal"
import { returnedPath, unpackBuild } from "@effect-ci/ci/kept-build"

type Packed = string | number | boolean | null | ReadonlyArray<Packed> | { readonly [name: string]: Packed }
/** As JSON, exactly. An object keeps its values under `of`, so none is taken for another kind. Throws for what JSON can't hold. */
const pack = (value: unknown, holders: ReadonlyArray<unknown> = []): Packed => {
  if (value === undefined) return { is: "undefined" }
  if (value === null || typeof value === "string" || typeof value === "boolean") return value
  if (typeof value === "number") return Number.isFinite(value) && !Object.is(value, -0) ? value : { is: Object.is(value, -0) ? "-0" : String(value) }
  if (value instanceof Date) return { date: value.getTime() }
  if (value instanceof CI.Workspace && value.kind === "local") return { folder: value.cwd }
  if (typeof value !== "object" || holders.includes(value)) throw new Error("not plain data")
  const inside = [...holders, value]
  if (Array.isArray(value)) return value.map((each) => pack(each, inside))
  if (![Object.prototype, null].includes(Object.getPrototypeOf(value))) throw new Error("not plain data")
  return { of: Object.entries(value).map(([name, each]) => [name, pack(each, inside)]) }
}
const unpack = (packed: Packed): unknown => {
  if (packed === null || typeof packed !== "object") return packed
  if (Array.isArray(packed)) return packed.map(unpack)
  const { is, date, folder, of } = packed as { readonly is?: string; readonly date?: number; readonly folder?: string; readonly of?: ReadonlyArray<readonly [string, Packed]> }
  return is !== undefined ? is === "undefined" ? undefined : Number(is) : date !== undefined ? new Date(date) : folder !== undefined ? CI.Workspace.local(folder)
    : Object.fromEntries(of!.map(([name, each]) => [name, unpack(each)]))
}

const file = (root: string) => join(root, ".effect-ci/cache/passed-steps.json")
/** The attempt that stopped to ask, with only the steps that passed. Undefined for a run nobody answered yet. */
export const passedSteps = (root: string, environment: NodeJS.ProcessEnv): CI.WorkflowRerun | undefined => {
  if (environment.EFFECT_CI_HOSTED_APPROVALS !== "1") return undefined
  let text: string | undefined
  try { text = readFileSync(file(root), "utf8") } catch { /* None passed. */ }
  // After a no, each rollback is a command of its own.
  const undoing = environment[CIInternal.undoVariable] === "1"
  if (!undoing) rmSync(file(root), { force: true })
  // The first attempt has no answer yet: what is there, a commit brought.
  if (!text || !undoing && !Object.keys(environment).some((name) => name.startsWith(CIInternal.approvedRequestPrefix))) return undefined
  const { outputs, variables, ...attempt } = JSON.parse(text) as Omit<CI.WorkflowAttempt, "outputs"> & { readonly outputs: Readonly<Record<string, Packed>>; readonly variables: ReadonlyArray<string> }
  // The pass depends on what they read too. Their files a host knows from its trace of that attempt.
  for (const name of variables) CIInternal.readVariables.add(name)
  return { previous: { ...attempt, outputs: Object.fromEntries(Object.entries(outputs).map(([id, value]) => [id, unpack(value)])) }, steps: [] }
}
/** Keeps them. A step that returned what can't be kept, a function or a secret, runs again. */
export const keepPassedSteps = (root: string, attempt: CI.WorkflowAttempt): void => {
  const outputs = Object.fromEntries(Object.entries(attempt.outputs).flatMap(([id, value]) => { try {
    const packed = pack(value), text = JSON.stringify(packed)
    // The workspace is saved while the run waits: no secret goes into it.
    return CI.scrubSecrets(text) === text ? [[id, packed] as const] : []
  } catch { return [] } }))
  mkdirSync(dirname(file(root)), { recursive: true })
  writeFileSync(file(root), JSON.stringify({ ...attempt, plan: { ...attempt.plan, nodes: attempt.plan.nodes.filter(({ id }) => Object.hasOwn(outputs, id)) }, outputs, variables: [...CIInternal.readVariables] }), { mode: 0o600 })
}
/** Leaves what the steps of this run returned for the host's pack of what they wrote. One can't be kept: neither can the pack. Nor when
 * the workflow gave a step a service: the deploy's own may be another. */
export const keepReturned = (root: string, attempt: CI.WorkflowAttempt): void => {
  const at = join(root, returnedPath)
  rmSync(at, { force: true })
  if (CIInternal.givenSteps.size) return
  try {
    const text = JSON.stringify(Object.entries(attempt.outputs).map(([id, value]) => [id, pack(value)]))
    if (CI.scrubSecrets(text) === text) writeFileSync(at, text)
  } catch { /* The next run builds. */ }
}
/** What the host brought instead of the step this run starts with. */
export const broughtStep = (root: string, environment: NodeJS.ProcessEnv): CIInternal.BroughtStep | undefined => {
  const text = environment[CIInternal.broughtVariable]
  if (!text) return undefined
  const { id, path, said, no } = JSON.parse(text) as { readonly id: string; readonly path?: string; readonly said?: string; readonly no?: string }
  const variables = JSON.stringify(process.env)
  return path ? { id, said: said!, sameVariables: () => JSON.stringify(process.env) === variables, open: () => new Map((JSON.parse(unpackBuild(root, path)) as ReadonlyArray<readonly [string, Packed]>).map(([id, value]) => [id, unpack(value)])) }
    : { id, said: `ran, ${no}` }
}
/** The rollbacks of the steps that passed, last first: what a no to the question undoes. */
export const rollbacksOf = (plan: CI.WorkflowPlan): ReadonlyArray<string> => {
  const passed = plan.nodes.filter(({ status }) => status === "complete" || status === "reused" || status === "verified").map(({ id }) => id).reverse()
  return passed.flatMap((id) => plan.nodes.filter(({ rollbackFor }) => rollbackFor === id).map(({ id }) => id))
}
