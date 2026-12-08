import * as API from "@distilled.cloud/cloudflare/workers"
import { CloudflareEnvironment } from "@alchemy.run/cloudflare/CloudflareEnvironment"
import { Resource } from "alchemy/Resource"
import * as Provider from "alchemy/Provider"
import * as Effect from "effect/Effect"
import * as Redacted from "effect/Redacted"

/** Initialize a write-only secret without rotating an existing value. Retained on removal. */
export interface WriteOnceWorkerSecret extends Resource<"Cloudflare.WriteOnceWorkerSecret", {
  scriptName: string
  name: string
  value: Redacted.Redacted<string>
}, { accountId: string; scriptName: string; name: string }> {}
export const WriteOnceWorkerSecret = Resource<WriteOnceWorkerSecret>("Cloudflare.WriteOnceWorkerSecret")
export const WriteOnceWorkerSecretProvider = () => Provider.succeed(WriteOnceWorkerSecret, {
  read: Effect.fn(function* ({ output }) {
    if (!output) return undefined
    const secrets = yield* API.listScriptSecrets({ accountId: output.accountId, scriptName: output.scriptName })
    return secrets.result.some(secret => secret.name === output.name) ? output : undefined
  }),
  reconcile: Effect.fn(function* ({ news }) {
    const { accountId } = yield* yield* CloudflareEnvironment
    const identity = { accountId, scriptName: news.scriptName, name: news.name }
    const secrets = yield* API.listScriptSecrets({ accountId, scriptName: news.scriptName })
    if (!secrets.result.some(secret => secret.name === news.name)) {
      yield* API.putScriptSecret({ ...identity, type: "secret_text", text: Redacted.value(news.value) })
    }
    return identity
  }),
  delete: () => Effect.void,
})
