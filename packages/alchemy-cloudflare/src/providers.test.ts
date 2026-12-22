import { strict as assert } from "node:assert"
import { createServer } from "node:http"
import { test } from "node:test"
import type * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Redacted from "effect/Redacted"
import * as HttpClientRequest from "effect/http/HttpClientRequest"
import type { Worker } from "@alchemy.run/cloudflare"
import { declareWorkflowExports, WorkerProvider } from "./worker-provider.ts"
import * as FetchHttpClient from "effect/http/FetchHttpClient"
import * as Credentials from "@distilled.cloud/cloudflare/Credentials"
import { CloudflareEnvironment } from "@alchemy.run/cloudflare/CloudflareEnvironment"
import { Provider } from "alchemy/Provider"
import type { ProviderService } from "alchemy/Provider"
import type { ResourceLike } from "alchemy/Resource"
import { Workflow, WorkflowProvider } from "./workflow.ts"
import { WorkerEventTriggers, WorkerEventTriggersProvider } from "./worker-event-triggers.ts"
import { WorkerSecrets, WorkerSecretsProvider } from "./worker-secrets.ts"
import { WriteOnceWorkerSecret, WriteOnceWorkerSecretProvider } from "./write-once-worker-secret.ts"

// Exercise the real Distilled serializers against a local Cloudflare API fixture.
// This checks the API contract, including snake_case fields and response envelopes.
test("providers preserve adopted keys and reconcile workflow concurrency and event targets", async () => {
  let workflow: Record<string, unknown> | undefined
  let concurrency: unknown
  let triggers: unknown[] = []
  const secrets = new Map<string, string>([["adopted", "original-key"]])
  const writes: string[] = []
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk)
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined
    const path = new URL(req.url!, "http://localhost").pathname
    let result: unknown
    if (req.method !== "GET") writes.push(`${req.method} ${path}`)
    // Worker `gone` doesn't exist; `refuses` does, and rejects its triggers.
    const refused = path === "/accounts/account/workers/scripts/gone/schedules" ? { status: 404, code: 10007 }
      : /\/triggers\/(gone|refuses)$/.test(path) ? { status: 400, code: 99999 } : undefined
    if (refused) {
      res.writeHead(refused.status, { "content-type": "application/json" })
      res.end(JSON.stringify({ success: false, errors: [{ code: refused.code, message: "no" }] }))
      return
    }
    if (path.endsWith("/workers/scripts/host/settings")) {
      result = { bindings: [{ type: "plain_text", name: "SIZE", text: "lite" }] }
    } else if (path.endsWith("/schedules")) {
      result = { schedules: [] }
    } else if (path.endsWith("/secrets-bulk") && req.method === "PATCH") {
      // A JSON Merge Patch, as Cloudflare documents it: null deletes, and what isn't named stays.
      for (const [name, value] of Object.entries(body.secrets as Record<string, { text: string } | null>)) if (value) secrets.set(name, value.text); else secrets.delete(name)
      result = body.secrets
    } else if (path.endsWith("/deployments")) {
      result = { deployments: [{ id: "live", source: "api", strategy: "percentage", created_on: "2026-12-08T00:00:00Z", versions: [{ version_id: "with-secrets", percentage: 100 }] }] }
    } else if (path.endsWith("/secrets")) {
      if (req.method === "PUT") {
        secrets.set(body.name, body.text)
        result = body
      } else result = [...secrets.keys()].map(name => ({ name, type: "secret_text", text: "" }))
    } else if (path.includes("/triggers/")) {
      if (req.method === "PUT") triggers = body
      result = { triggers }
    } else if (path.endsWith("/versions")) {
      result = [{ id: "version", class_name: "Run", created_on: "2026-12-08T00:00:00Z", modified_on: "2026-12-08T00:00:00Z", has_dag: false, language: "javascript", workflow_id: "workflow", concurrency }]
    } else if (path.endsWith("/workflows/run")) {
      if (req.method === "PUT") {
        concurrency = body.concurrency
        workflow = { id: "workflow", name: "run", class_name: body.class_name, script_name: body.script_name,
          created_on: "2026-12-08T00:00:00Z", modified_on: "2026-12-08T00:00:00Z", triggered_on: "2026-12-08T00:00:00Z", instances: {}, schedules: body.schedules }
      } else if (req.method === "DELETE") workflow = undefined
      if (!workflow && req.method === "GET") {
        res.writeHead(404, { "content-type": "application/json" })
        res.end(JSON.stringify({ success: false, errors: [{ code: 10200, message: "Workflow not found" }] }))
        return
      }
      result = workflow ?? {}
    } else {
      res.writeHead(500); res.end(`Unexpected endpoint: ${path}`); return
    }
    res.writeHead(200, { "content-type": "application/json" })
    res.end(JSON.stringify({ success: true, errors: [], messages: [], result }))
  })
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
  const address = server.address() as { port: number }
  const environment = Layer.mergeAll(
    Credentials.fromApiToken({ apiToken: Redacted.make("fixture"), apiBaseUrl: `http://127.0.0.1:${address.port}` }),
    FetchHttpClient.layer,
    Layer.succeed(CloudflareEnvironment, Effect.succeed({ type: "apiToken" as const, apiToken: Redacted.make("fixture"), accountId: "account", source: { type: "env" as const } })),
  )
  const nativeWorker = Layer.succeed(Provider<Worker>("Cloudflare.Worker") as unknown as Context.Key<unknown, unknown>, { diff: () => Effect.undefined } as never)
  const providers = Layer.mergeAll(WorkflowProvider, WorkerEventTriggersProvider, WriteOnceWorkerSecretProvider, WorkerSecretsProvider, WorkerProvider.pipe(Layer.provide(nativeWorker))).pipe(Layer.provideMerge(environment))
  // The providers don't use reporting services; the fixture supplies the engine identity.
  const input = <R extends ResourceLike>(news: R["Props"], output?: R["Attributes"]) => ({
    id: "fixture", fqn: "Fixture/fixture", instanceId: "fixture", news, output, olds: undefined, bindings: [],
    session: { note: () => Effect.void },
  } as unknown as Parameters<ProviderService<R>["reconcile"]>[0])
  try {
    await Effect.runPromise(Effect.gen(function* () {
      const secret = yield* Provider<WriteOnceWorkerSecret>(WriteOnceWorkerSecret.Type)
      const adopted = { scriptName: "host", name: "adopted", value: Redacted.make("replacement") }
      yield* secret.reconcile(input<WriteOnceWorkerSecret>(adopted))
      assert.equal(secrets.get("adopted"), "original-key")
      const fresh = { ...adopted, name: "fresh", value: Redacted.make("new-key") }
      const created = yield* secret.reconcile(input<WriteOnceWorkerSecret>(fresh))
      yield* secret.reconcile(input<WriteOnceWorkerSecret>({ ...fresh, value: Redacted.make("different") }, created))
      assert.equal(secrets.get("fresh"), "new-key")
      assert.equal(writes.filter(path => path.endsWith("/secrets")).length, 1)

      // `ci setup` with one secret in its environment: the host's others stay.
      const before = Object.fromEntries(secrets), runSecrets = yield* Provider<WorkerSecrets>(WorkerSecrets.Type)
      const rotated = yield* runSecrets.reconcile(input<WorkerSecrets>({ scriptName: "host", versionId: "uploaded", secrets: { EFFECT_CI_SECRET_A: Redacted.make("a2") } }))
      assert.equal(rotated.versionId, "with-secrets")
      assert.deepEqual(Object.fromEntries(secrets), { ...before, EFFECT_CI_SECRET_A: "a2" })

      const run = yield* Provider<Workflow>(Workflow.Type)
      const props = { workflowName: "run", className: "Run", scriptName: "host", concurrency: { limit: 3 }, schedules: ["0 3 * * *"] }
      const first = yield* run.reconcile(input<Workflow>(props))
      assert.deepEqual(first.schedules, ["0 3 * * *"])
      assert.deepEqual(first.concurrency, { limit: 3 })
      const conflict = yield* run.reconcile(input<Workflow>(props)).pipe(Effect.flip)
      assert.equal(conflict._tag, "OwnedBySomeoneElse")
      const invalid = yield* run.reconcile(input<Workflow>({ ...props, concurrency: { limit: 0 } }, first)).pipe(Effect.flip)
      assert.match(invalid.message ?? "", /positive integer/)
      const observed = yield* run.read!({ id: "fixture", fqn: "Fixture/fixture", instanceId: "fixture", olds: props, output: first })
      assert.deepEqual(observed?.concurrency, { limit: 3 })
      const updated = yield* run.reconcile(input<Workflow>({ ...props, concurrency: { limit: 7 } }, first))
      assert.deepEqual(updated.concurrency, { limit: 7 })
      assert.equal(updated.scriptName, "host")
      const diff = yield* run.diff!({ id: "fixture", fqn: "Fixture/fixture", instanceId: "fixture", olds: props, news: props, output: updated,
        oldBindings: [{ sid: "host", data: { scriptName: "host", versionId: "v1" } }],
        newBindings: [{ sid: "host", data: { scriptName: "host", versionId: "v2" } }],
      })
      assert.deepEqual(diff, { action: "update" }, "a new Worker version must re-register the Workflow")
      const again = (limit: number) => run.diff!({ id: "fixture", fqn: "Fixture/fixture", instanceId: "fixture", olds: { ...props, concurrency: { limit } }, news: { ...props, concurrency: { limit } }, output: updated, oldBindings: [], newBindings: [] })
      assert.equal(yield* again(7), undefined)
      assert.deepEqual(yield* again(3), { action: "update" }, "the last deploy wrote 3, and Cloudflare has 7 since")

      const worker = yield* Provider<Worker>("Cloudflare.Worker")
      const size = (SIZE: string) => worker.diff!({ id: "Host", fqn: "Host", instanceId: "fixture", olds: { env: { SIZE } }, news: { env: { SIZE, OTHER: {} } }, output: { accountId: "account", workerName: "host" }, oldBindings: [], newBindings: [] } as never)
      assert.equal(yield* size("lite"), undefined)
      assert.deepEqual(yield* size("standard-4"), { action: "update" }, "changed on Cloudflare since the last deploy")

      const events = yield* Provider<WorkerEventTriggers>(WorkerEventTriggers.Type)
      const desired = [{ type: "cf.artifacts.repo.pushed", filter: { namespace: "projects" }, targets: [{ type: "workflow", workflowName: "run", scriptName: "host" }] }]
      const eventInput = input<WorkerEventTriggers>({ scriptName: "host", triggers: desired })
      const bound = yield* events.reconcile(eventInput)
      assert.deepEqual(bound.triggers, desired)
      yield* events.delete({ ...eventInput, olds: eventInput.news, output: bound })
      assert.deepEqual(triggers, [])
      yield* events.delete({ ...eventInput, olds: eventInput.news, output: { ...bound, scriptName: "gone" } })
      // Only then: a Worker that is still there keeps its error.
      yield* events.delete({ ...eventInput, olds: eventInput.news, output: { ...bound, scriptName: "refuses" } }).pipe(Effect.flip)
      yield* run.delete({ ...input<Workflow>(props), olds: props, output: updated })
      assert.equal(workflow, undefined)
    }).pipe(Effect.provide(providers)))
  } finally {
    server.closeAllConnections()
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  }
})


test("Worker uploads declare local Workflow exports without disturbing DOs or external bindings", async () => {
  const metadata = {
    exports: { Workspace: { type: "durable-object", storage: "sqlite" }, Outbound: { type: "worker" } },
    bindings: [
      { type: "workflow", name: "RUN", workflow_name: "run", class_name: "Run" },
      { type: "workflow", name: "EXTERNAL", workflow_name: "external", class_name: "External", script_name: "another-worker" },
    ],
  }
  const form = new FormData()
  form.set("metadata", new Blob([JSON.stringify(metadata)], { type: "application/json" }))
  form.set("index.js", new Blob(["export default {}"], { type: "application/javascript+module" }))
  const request = HttpClientRequest.put("https://api.cloudflare.com/client/v4/accounts/account/workers/scripts/host")
    .pipe(HttpClientRequest.bodyFormData(form))
  const result = await Effect.runPromise(declareWorkflowExports(request))
  assert.equal(result.body._tag, "FormData")
  if (result.body._tag !== "FormData") throw Error("Missing multipart upload")
  const uploaded = JSON.parse(String(result.body.formData.get("metadata")))
  assert.deepEqual(uploaded.exports, { ...metadata.exports, Run: { type: "workflow", name: "run" } })
  assert.deepEqual(uploaded.bindings, metadata.bindings)
  assert.equal(await (result.body.formData.get("index.js") as Blob).text(), "export default {}")
})

test("withCredentials runs one provider with its own Cloudflare credentials", async () => {
  const { withCredentials, tokenCredentials } = await import("./scoped-credentials.ts")
  const type = "Test.TokenScoped"
  const token = Effect.gen(function* () {
    const credentials = yield* yield* Credentials.Credentials
    return credentials.type === "apiToken" ? Redacted.value(credentials.apiToken) : credentials.type
  })
  const base = Layer.succeed(Provider(type) as never, { reconcile: () => token, list: () => Effect.succeed([]), stables: ["id"] } as never)
  const scoped = withCredentials(type, base, tokenCredentials("issuer"))
  const reconcile = (layer: Layer.Layer<never, never, never>) => Effect.runPromise(Effect.gen(function* () {
    const service = yield* Provider(type) as unknown as Effect.Effect<{ reconcile: () => Effect.Effect<string>; stables: string[] }>
    return [yield* service.reconcile(), service.stables] as const
  }).pipe(Effect.provide(layer), Effect.provideService(Credentials.Credentials, tokenCredentials("deployment"))))
  assert.deepEqual(await reconcile(base as never), ["deployment", ["id"]])
  assert.deepEqual(await reconcile(scoped as never), ["issuer", ["id"]])
})
