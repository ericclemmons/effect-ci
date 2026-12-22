import * as API from "@distilled.cloud/cloudflare/workflows"
import { CloudflareEnvironment } from "@alchemy.run/cloudflare/CloudflareEnvironment"
import type { WorkflowResource } from "@alchemy.run/cloudflare/Workflows/Workflow"
import { Unowned, OwnedBySomeoneElse } from "alchemy/AdoptPolicy"
import { isResolved } from "alchemy/Diff"
import { Resource } from "alchemy/Resource"
import * as Provider from "alchemy/Provider"
import * as Effect from "effect/Effect"
import * as Data from "effect/Data"

class InvalidResource extends Data.TaggedError("InvalidResource")<{ message: string }> {}

/** Alchemy's Workflow resource contract, extended with the public concurrency field. */
export interface Workflow extends Resource<"Cloudflare.Workflow",
  WorkflowResource["Props"] & { workflowName: string; concurrency?: { limit: number } },
  WorkflowResource["Attributes"] & { concurrency: { limit?: number | null | undefined } | undefined },
  { scriptName: string; versionId?: string | undefined }
> {}
export const Workflow = Resource<Workflow>("Cloudflare.Workflow")

const get = (accountId: string, workflowName: string) => Effect.gen(function* () {
  const workflow = yield* API.getWorkflow({ accountId, workflowName }).pipe(Effect.catchTag("WorkflowNotFound", () => Effect.undefined))
  if (!workflow) return undefined
  const versions = yield* API.listVersions({ accountId, workflowName, perPage: 1 })
  return { ...workflow, concurrency: versions.result[0]?.concurrency ?? undefined }
})
const attributes = (accountId: string, workflow: API.GetWorkflowResponse & { concurrency: { limit?: number | null | undefined } | undefined }): Workflow["Attributes"] => ({
  accountId, workflowId: workflow.id, workflowName: workflow.name, className: workflow.className,
  scriptName: workflow.scriptName, schedules: workflow.schedules?.map(s => s.cron) ?? [],
  jurisdiction: workflow.jurisdiction ?? undefined, concurrency: workflow.concurrency ?? undefined,
})

export const WorkflowProvider = Provider.succeed(Workflow, {
  stables: ["workflowId", "workflowName", "accountId"],
  diff: Effect.fn(function* ({ olds, news, output, oldBindings, newBindings }) {
    // Avoid implicit deletion of running instances: changing identity needs a new declaration.
    if (olds && isResolved(news) && (olds.workflowName !== news.workflowName || olds.jurisdiction !== news.jurisdiction))
      return yield* new InvalidResource({ message: "Declare a new Workflow for a different name or jurisdiction" })
    // Reapply configuration after a Worker upload declares its Workflow exports.
    if (!isResolved(newBindings) || JSON.stringify(oldBindings) !== JSON.stringify(newBindings))
      return { action: "update" } as const
    // Changed on Cloudflare since: Alchemy's own record of the last deploy doesn't show it.
    if (output && isResolved(news) && news.concurrency) {
      const live = yield* get(output.accountId, output.workflowName)
      if (live && live.concurrency?.limit !== news.concurrency.limit) return { action: "update" } as const
    }
    return undefined
  }),
  read: Effect.fn(function* ({ output, olds }) {
    if (!olds?.workflowName && !output) return undefined
    const { accountId } = yield* yield* CloudflareEnvironment
    const found = yield* get(accountId, output?.workflowName ?? olds!.workflowName)
    if (!found) return undefined
    const value = attributes(accountId, found)
    return output ? value : Unowned(value)
  }),
  reconcile: Effect.fn(function* ({ news, output, bindings }) {
    const { accountId } = yield* yield* CloudflareEnvironment
    const scripts = [...new Set([news.scriptName, ...bindings.map(b => b.data.scriptName)].filter((s): s is string => !!s))]
    if (scripts.length !== 1) return yield* new InvalidResource({ message: "A Workflow must have exactly one hosting Worker" })
    if (news.concurrency && (!Number.isInteger(news.concurrency.limit) || news.concurrency.limit < 1))
      return yield* new InvalidResource({ message: "Workflow concurrency must be a positive integer" })
    const existing = yield* get(accountId, news.workflowName)
    if (existing && !output) return yield* new OwnedBySomeoneElse({ resourceType: "Cloudflare.Workflow", logicalId: news.workflowName,
      physicalName: news.workflowName, message: "Workflow already exists, and the deployment state doesn't hold it" })
    yield* API.putWorkflow({ accountId, workflowName: news.workflowName, scriptName: scripts[0]!, className: news.className,
      concurrency: news.concurrency, limits: news.limits, jurisdiction: news.jurisdiction,
      schedules: (news.schedules ?? existing?.schedules?.map(s => s.cron) ?? []).map(cron => ({ cron })),
    })
    const observed = yield* get(accountId, news.workflowName)
    if (!observed) return yield* new InvalidResource({ message: "Workflow absent after update" })
    return attributes(accountId, observed)
  }),
  delete: Effect.fn(function* ({ output }) {
    yield* API.deleteWorkflow({ accountId: output.accountId, workflowName: output.workflowName })
      .pipe(Effect.catchTag("WorkflowNotFound", () => Effect.void))
  }),
})
