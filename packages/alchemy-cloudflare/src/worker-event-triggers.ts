import * as API from "@distilled.cloud/cloudflare/workers"
import { CloudflareEnvironment } from "@alchemy.run/cloudflare/CloudflareEnvironment"
import { Unowned } from "alchemy/AdoptPolicy"
import { isResolved } from "alchemy/Diff"
import { Resource } from "alchemy/Resource"
import * as Provider from "alchemy/Provider"
import * as Effect from "effect/Effect"
import * as Data from "effect/Data"

class InvalidResource extends Data.TaggedError("InvalidResource")<{ message: string }> {}

/** Owns the complete event-trigger set of one Worker. Targets must already exist. */
export interface WorkerEventTriggers extends Resource<"Cloudflare.WorkerEventTriggers", {
  scriptName: string
  triggers: API.EventTrigger[]
}, { accountId: string; scriptName: string; triggers: API.EventTrigger[] }> {}
export const WorkerEventTriggers = Resource<WorkerEventTriggers>("Cloudflare.WorkerEventTriggers")
export const WorkerEventTriggersProvider = () => Provider.succeed(WorkerEventTriggers, {
  diff: Effect.fn(function* ({ olds, news }) {
    if (olds && isResolved(news) && olds.scriptName !== news.scriptName)
      return yield* Effect.fail(new InvalidResource({ message: "Declare a new trigger resource for a different Worker" }))
  }),
  read: Effect.fn(function* ({ output, olds }) {
    if (!olds?.scriptName && !output) return undefined
    const { accountId } = yield* yield* CloudflareEnvironment
    const scriptName = output?.scriptName ?? olds!.scriptName
    const result = yield* API.getScriptEventTriggers({ accountId, scriptName })
    const value = { accountId, scriptName, triggers: result.triggers }
    return !output && result.triggers.length ? Unowned(value) : output ? value : undefined
  }),
  reconcile: Effect.fn(function* ({ news }) {
    const { accountId } = yield* yield* CloudflareEnvironment
    const result = yield* API.putScriptEventTriggers({ accountId, scriptName: news.scriptName, body: news.triggers })
    return { accountId, scriptName: news.scriptName, triggers: result.triggers }
  }),
  delete: Effect.fn(function* ({ output }) {
    yield* API.putScriptEventTriggers({ accountId: output.accountId, scriptName: output.scriptName, body: [] })
  }),
})
