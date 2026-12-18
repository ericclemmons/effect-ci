import * as API from "@distilled.cloud/cloudflare/workers"
import { CloudflareEnvironment } from "@alchemy.run/cloudflare/CloudflareEnvironment"
import { Resource } from "alchemy/Resource"
import * as Provider from "alchemy/Provider"
import * as Effect from "effect/Effect"
import * as Redacted from "effect/Redacted"

/**
 * Worker secrets written in one new version after `versionId`. Its own `versionId` is
 * that version, so a binding pinned to it sees the secrets in the same deploy.
 * Changed values replace the old ones; secrets stay on the Worker when they leave the stack.
 */
export interface WorkerSecrets extends Resource<"Cloudflare.WorkerSecrets", {
  scriptName: string
  versionId: string | undefined
  secrets: Record<string, Redacted.Redacted<string>>
}, { accountId: string; scriptName: string; versionId: string | undefined }> {}
export const WorkerSecrets = Resource<WorkerSecrets>("Cloudflare.WorkerSecrets")
export const WorkerSecretsProvider = Provider.succeed(WorkerSecrets, {
  reconcile: Effect.fn(function* ({ news }) {
    const { accountId } = yield* yield* CloudflareEnvironment
    const { scriptName } = news
    yield* API.bulkUpdateScriptSecrets({
      accountId, scriptName,
      secrets: Object.fromEntries(Object.entries(news.secrets).map(([name, value]) =>
        [name, { name, type: "secret_text" as const, text: Redacted.value(value) }])),
    })
    // Deployments are newest first; the secrets' version takes all of the newest one.
    const { deployments } = yield* API.listScriptDeployments({ accountId, scriptName })
    const [live] = [...(deployments[0]?.versions ?? [])].sort((a, b) => b.percentage - a.percentage)
    return { accountId, scriptName, versionId: live?.versionId ?? news.versionId }
  }),
  delete: () => Effect.void,
})
