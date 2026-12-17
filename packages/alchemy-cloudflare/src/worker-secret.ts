import * as API from "@distilled.cloud/cloudflare/workers"
import { CloudflareEnvironment } from "@alchemy.run/cloudflare/CloudflareEnvironment"
import { Resource } from "alchemy/Resource"
import * as Provider from "alchemy/Provider"
import * as Effect from "effect/Effect"
import * as Redacted from "effect/Redacted"

/** A Worker secret that a changed value replaces. Kept on the Worker when it leaves the stack. */
export interface WorkerSecret extends Resource<"Cloudflare.WorkerSecret", {
  scriptName: string
  name: string
  value: Redacted.Redacted<string>
}, { accountId: string; scriptName: string; name: string }> {}
export const WorkerSecret = Resource<WorkerSecret>("Cloudflare.WorkerSecret")
export const WorkerSecretProvider = Provider.succeed(WorkerSecret, {
  read: Effect.fn(function* ({ output }) {
    if (!output) return undefined
    const secrets = yield* API.listScriptSecrets({ accountId: output.accountId, scriptName: output.scriptName })
    return secrets.result.some(secret => secret.name === output.name) ? output : undefined
  }),
  reconcile: Effect.fn(function* ({ news }) {
    const { accountId } = yield* yield* CloudflareEnvironment
    const identity = { accountId, scriptName: news.scriptName, name: news.name }
    yield* API.putScriptSecret({ ...identity, type: "secret_text", text: Redacted.value(news.value) })
    return identity
  }),
  delete: () => Effect.void,
})
