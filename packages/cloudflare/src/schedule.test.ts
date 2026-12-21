import assert from "node:assert/strict"
import test from "node:test"
import type { WorkflowStep } from "cloudflare:workers"
import * as CI from "@effect-ci/ci"
import * as CIInternal from "@effect-ci/ci/internal"
import { scheduledParameters, workflowSchedules } from "./schedule.ts"

test("a scheduled instance pins the default branch once; the next tick sees its new head", async () => {
  const program = { schedule: "0 3 * * *" }
  const [cron] = workflowSchedules(program)
  assert.equal(cron, "0 3 * * *")
  const repository = "https://github.com/example/site.git"
  const first = "a".repeat(40), next = "b".repeat(40)
  let head = first
  const config = {
    ...program,
    source: async () => ({ repository, revision: head, ref: "refs/heads/main" }),
  }
  const instance = () => {
    const journal = new Map<string, unknown>()
    return { do: async (key: string, read: () => Promise<unknown>) => {
      if (!journal.has(key)) {
        journal.set(key, await read())
      }
      return journal.get(key)
    } } as unknown as WorkflowStep
  }
  const at = (time: string) => ({ cron, scheduledTime: Date.parse(`2026-12-15T${time}:00Z`) })
  const tick = at("03:00"), step = instance()
  const workflow = CI.workflow("nightly", function* () {
    const event = yield* CI.WorkflowEvent
    return [event._tag, event.sha, event.ref, event._tag === "Schedule" ? { cron: event.cron, scheduledTime: event.scheduledTime } : undefined]
  })
  for (const time of ["02:59", "03:01"]) {
    await assert.rejects(scheduledParameters(at(time), instance(), {}, config), /Unexpected/)
  }
  const run = async (clock: typeof tick, checkpoint: WorkflowStep) => {
    const { revision, event } = await scheduledParameters(clock, checkpoint, {}, config)
    const result = await CI.runPromise(workflow, { output: "silent", event: CIInternal.eventFromName(event.type, { provider: "cloudflare", ref: event.ref, payload: event.payload, sha: revision }) })
    return result.value
  }
  const today = ["Schedule", first, "refs/heads/main", tick]
  assert.deepEqual(await run(tick, step), today)
  head = next
  assert.deepEqual(await run(tick, step), today)
  const tomorrow = { cron, scheduledTime: tick.scheduledTime + 86_400_000 }
  assert.deepEqual(await run(tomorrow, instance()), ["Schedule", next, "refs/heads/main", tomorrow])
  await assert.rejects(scheduledParameters(tick, instance(), {}, undefined), /not configured/)
  assert.throws(() => workflowSchedules({ schedule: "0 0 3 * * *" }))
  assert.throws(() => workflowSchedules({ schedule: "0 99 * * *" }))
  // With no event, a run is a local Push, as a plain `effect-ci run` is.
  const local = await CI.runPromise(workflow, { output: "silent" })
  assert.equal(local.value?.at(0), "Push")
})
