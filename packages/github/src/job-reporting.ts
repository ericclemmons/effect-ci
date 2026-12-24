import type { RuntimeEvent } from "@effect-ci/ci"
import { createdCheck, headers, recoverable } from "./check-create.ts"
import { createCheck, updateCheck, type CreateCheckOptions } from "./index.ts"
import type { Reporter, ReporterClient } from "./reporter.ts"

// How a GitHub Actions job reports to GitHub (run.run.ts). The host doesn't use this: its Workflow steps have their own rules.

const delays = [250, 750, 1500]

/** The connection ended before the whole answer was there: GitHub may or may not have done what was asked. */
const lost = (error: unknown) => error instanceof TypeError || (error as Error | undefined)?.name === "TimeoutError"

const reason = (error: unknown): string => {
  const { message, cause } = error instanceof Error ? error : Error(String(error))
  return cause instanceof Error && cause.message ? `${message} (${cause.message})` : message
}

const retried = async <A>(request: () => Promise<A>): Promise<A> => {
  for (let attempt = 0; ; attempt++) {
    try { return await request() } catch (error) {
      const delay = delays[attempt]
      if (!lost(error) || delay === undefined) throw error
      await new Promise(resolve => setTimeout(resolve, delay))
    }
  }
}

/** Asks again after a lost connection. An update is the same each time. A creation whose answer got lost may have made
 * its check: the next try looks for that check first, and updates it. Without an identity to look for, it isn't tried again. */
export const jobClient = (): ReporterClient => {
  const unsure = new Map<string, { readonly options: CreateCheckOptions; readonly error: unknown }>()
  const update: ReporterClient["updateCheck"] = options => retried(() => updateCheck(options))
  return {
    updateCheck: update,
    createCheck: options => retried(async () => {
      const key = options.externalId ?? options.name, before = unsure.get(key)
      if (before) {
        if (!recoverable(before.options)) throw before.error
        const made = await createdCheck(before.options, headers(options.token))
        if (made) {
          const check = await update({ ...options, checkId: made.id })
          unsure.delete(key)
          return check
        }
        unsure.delete(key)
      }
      try { return await createCheck(options) } catch (error) {
        unsure.set(key, { options, error: lost(error) && !recoverable(options) ? Error(`GitHub may have made the check "${options.name}": ${reason(error)}`) : error })
        throw error
      }
    }),
  }
}

/** Reports a job's events. A step's news that doesn't reach GitHub only warns, and is sent again before the result. */
export const jobReport = (reporter: Reporter, warn: (message: string) => void = console.warn) => {
  type Plan = Extract<RuntimeEvent, { type: "workflow.plan" }>
  type Status = Extract<RuntimeEvent, { type: "step.status" }>
  const missed = new Map<string, Status>()
  let missedPlan: Plan | undefined
  /** Throws when a step's state still can't be told, after it tried every one of them. */
  const catchUp = async () => {
    const errors: unknown[] = []
    // The plan comes last, with each step's final state.
    for (const event of [...missed.values(), ...(missedPlan ? [missedPlan] : [])]) await reporter.report(event).catch((error: unknown) => errors.push(error))
    if (errors.length) throw errors[0]
  }
  /** Every step's state first, then the end; both are tried whatever happens to the other. */
  const end = async (last: () => Promise<void>) => {
    const results = [await catchUp().catch((error: unknown) => ({ error })), await last().catch((error: unknown) => ({ error }))]
    const failed = results.find(result => result !== undefined)
    if (failed) throw Error(`The result didn't reach GitHub, so its checks may be out of date: ${reason(failed.error)}`, { cause: failed.error })
  }
  return {
    /** Throws only for the run's result. */
    event: async (event: RuntimeEvent): Promise<void> => {
      if (event.type === "workflow.completed") return end(() => reporter.report(event))
      try {
        await reporter.report(event)
        if (event.type === "step.status") missed.delete(event.stepId)
      } catch (error) {
        if (event.type === "step.status") missed.set(event.stepId, event)
        if (event.type === "workflow.plan") missedPlan = event
        warn(`GitHub didn't get the progress of ${"stepId" in event ? `"${event.stepId}"` : "this run"}: ${reason(error)}. The run goes on, and its result is sent at the end.`)
      }
    },
    /** The run stopped without a result. */
    abort: () => end(() => reporter.abort()),
  }
}
