import { Worker } from "@alchemy.run/cloudflare"
import * as API from "@distilled.cloud/cloudflare/workers"
import * as Provider from "alchemy/Provider"
import * as Effect from "effect/Effect"
import * as HttpClient from "effect/http/HttpClient"
import * as HttpClientRequest from "effect/http/HttpClientRequest"

/** Add Cloudflare's declarative Workflow exports to native Worker uploads.
 * The native provider continues to own bundling, adoption, DO migrations and deletion.
 * Distilled's current export schema lacks Workflow fields, so extend the wire
 * metadata after serialization until upstream exposes them.
 */
export const WorkerProvider = Provider.effect(Worker, Effect.gen(function* () {
  const native = yield* Provider.findProviderByType<Worker>("Cloudflare.Worker")
  return {
    ...native,
    version: (native.version ?? 0) + 1,
    diff: Effect.fn(function* (input) {
      const action = yield* native.diff!(input)
      if (action || !input.output) return action
      // A setting changed on Cloudflare since: Alchemy's own record of the last deploy doesn't show it.
      const live = yield* API.getScriptScriptAndVersionSetting({ accountId: input.output.accountId, scriptName: input.output.workerName }).pipe(Effect.orElseSucceed(() => undefined))
      const texts = new Map((live?.bindings ?? []).flatMap(binding => binding.type === "plain_text" ? [[binding.name, binding.text] as const] : []))
      if (live && Object.entries((input.news as { env?: Record<string, unknown> }).env ?? {}).some(([name, value]) => typeof value === "string" && value !== (texts.get(name) ?? ""))) return { action: "update" } as const
      return undefined
    }),
    reconcile: Effect.fn(function* (input) {
      const client = yield* HttpClient.HttpClient
      return yield* native.reconcile(input).pipe(Effect.provideService(HttpClient.HttpClient,
        HttpClient.mapRequestEffect(client, declareWorkflowExports)))
    }),
  }
}))

/** Translate local Workflow bindings into the public multipart upload contract. */
export const declareWorkflowExports = (request: HttpClientRequest.HttpClientRequest) => Effect.gen(function* () {
  if (request.body._tag !== "FormData" || !/\/workers\/scripts\//.test(request.url)) return request
  const form = request.body.formData
  const part = form.get("metadata")
  if (!part) return request
  const metadata = JSON.parse(typeof part === "string" ? part : yield* Effect.promise(() => part.text()))
  const workflows = (metadata.bindings ?? []).filter((binding: { type: string; script_name?: string }) => binding.type === "workflow" && !binding.script_name)
  if (!workflows.length) return request
  metadata.exports ??= {}
  for (const binding of workflows) metadata.exports[binding.class_name] = { type: "workflow", name: binding.workflow_name }
  form.set("metadata", JSON.stringify(metadata))
  return HttpClientRequest.bodyFormData(request, form)
})
