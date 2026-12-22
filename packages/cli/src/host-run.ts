import { createHmac } from "node:crypto"
import { writeFileSync } from "node:fs"
import * as Effect from "effect/Effect"
import { MinimumLogLevel } from "effect/References"
import * as CI from "@effect-ci/ci"
import * as CIInternal from "@effect-ci/ci/internal"
import { watchShared } from "./shared-state.ts"

// What a host tells this process about the run, read before any project code, and gone from the environment commands get.
const taken = (name: string): string | undefined => { const text = process.env[name]; delete process.env[name]; return text }
const listed = taken("EFFECT_CI_ENDED_CHECKS"), soFar = taken("EFFECT_CI_RUN_SO_FAR"), texts = taken("EFFECT_CI_TAKEN"), report = taken("EFFECT_CI_REPORT")
const run = soFar === undefined ? undefined : JSON.parse(soFar) as { readonly goals: ReadonlyArray<string>; readonly ended: ReadonlyArray<CIInternal.EndedStep> }
const sealed = JSON.parse(texts ?? "{}") as Readonly<Record<string, string>>
const known: ReadonlyArray<CIInternal.EndedStep> | undefined = run?.ended ?? (listed === undefined ? undefined : JSON.parse(listed) as ReadonlyArray<CIInternal.EndedStep>)

/** The steps of the run that ended so far, with the texts this check may have. The workflow may ask for a step only then. */
export const endedSteps = known?.map((step) => "given" in step && Object.hasOwn(sealed, step.id) ? { ...step, sealed: sealed[step.id]! } : step)
/** What the whole run was asked for. */
export const runGoals = run?.goals ?? []

type Next = Pick<CIInternal.PlanChecks, "order" | "asked" | "values" | "checks">
const failed = (error: unknown): Next => ({ order: `failed: ${error instanceof Error ? error.message : String(error)}`, asked: [], values: {}, checks: [] })
/** What the workflow's code asks for once `ended` did, here: `ran` are the steps this process ran itself. */
const nextHere = (workflow: CI.Workflow<unknown>, options: CI.RunOptions, ended: ReadonlyArray<CIInternal.EndedStep>, ran?: ReadonlyMap<string, { readonly value: unknown }>): Promise<Next> =>
  Effect.runPromise(CI.run(CI.workflow(workflow.id, workflow.effect.pipe(Effect.provideService(MinimumLogLevel, "None"))), { ...options, mode: "plan", output: "silent", onEvent: () => {}, onAttempt: () => {} }).pipe(
    Effect.provideService(CIInternal.ChecksAsked, ended), Effect.provideService(CIInternal.StepsRan, ran))).then(({ plan }) => plan.next!, failed)
const secretNames = () => (process.env.EFFECT_CI_ENV ?? "").split(",").map((name) => name.trim()).filter(Boolean)

/** On a host, a check says what its steps returned, for the workflow's code and the checks after it. `finish` runs once it
 * passed; `compare` throws when it did more that the code goes by. */
export const hostCheck = async (workflow: CI.Workflow<unknown>, options: CI.RunOptions, step: string) => {
  if (report === undefined) return undefined
  const ended = endedSteps ?? [], before = await nextHere(workflow, options, ended)
  const names = secretNames(), secrets = names.length || texts !== undefined ? names.flatMap((name) => process.env[name] ?? []) : undefined
  const shared = watchShared([workflow.effect], new Set([step, ...before.checks.find(({ id }) => id === step)?.runs ?? []]))
  const alone = (what: string) => new CIInternal.WorkflowPlanError(`"${step}" ${what}, and only the Container it ran in sees that. Return it from the step instead: const changed = yield* step; if (changed) …`)
  const compare = () => { const changed = shared.changed(); if (changed !== undefined) throw alone(`changed ${changed}, which ci.ts or another step goes by`) }
  return { compare, finish: async (outputs: Readonly<Record<string, unknown>>): Promise<void> => {
    compare()
    const own = before.asked.filter((id) => Object.hasOwn(outputs, id)).map((id) => ({ id, ...CIInternal.give(outputs[id], (value) => value instanceof CI.Workspace, secrets) }))
    const plain = (step: CIInternal.EndedStep) => "given" in step ? { id: step.id, given: step.given } : step
    // A file it wrote, say. With other values than planned, the host compares this with its own plan.
    const { order } = await nextHere(workflow, options, [...ended, ...own.map(plain)], new Map(Object.entries(outputs).map(([id, value]) => [id, { value }])))
    if (order !== before.order && own.every(({ id, given }) => CIInternal.sameGiven(given, before.values[id] ?? CIInternal.nothing))) throw alone("did something else that ci.ts goes by, such as a file it wrote")
    const text = JSON.stringify({ gave: { values: Object.fromEntries(own.map(({ id, given }) => [id, given])), ended: ended.map(plain), order } satisfies CIInternal.StepsGave,
      sealed: Object.fromEntries(own.flatMap(({ id, sealed }) => sealed === undefined ? [] : [[id, sealed]])) })
    const [path, key] = JSON.parse(report) as [string, string]
    writeFileSync(path, `${createHmac("sha256", key).update(text).digest("hex")}\n${text}`, { mode: 0o600 })
  } }
}
