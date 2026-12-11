// Deploys the example's runner Worker on your own account (here the personal one,
// *.ericclemmons.workers.dev): one Workflow that builds the project's CI image or
// runs its checks in it, and the workspace Container class (standard-4).
//   cd examples/image-fanout && pnpm exec alchemy deploy --stage effect-ci-image-fanout
import * as Alchemy from "alchemy"
import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Providers from "@effect-ci/alchemy-cloudflare"
import { prepareDeployment } from "@effect-ci/app/infrastructure"
import { localState } from "alchemy/State/LocalState"
import { passphraseEncryption } from "alchemy/State/PassphraseEncryption"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { fileURLToPath } from "node:url"

await prepareDeployment()

const name = process.env.IMAGE_FANOUT_WORKER ?? "effect-ci-image-fanout"

export default Alchemy.Stack("ImageFanout", {
  providers: Providers.providers,
  state: localState().pipe(Layer.provide(passphraseEncryption()), Layer.orDie),
}, Effect.gen(function* () {
  // No image here: a run starts the managed image (builder) or the digest an image run pushed.
  const workspace = Cloudflare.Container("workspace", { schedulingPolicy: "durable_object" })
  const workflow = yield* Providers.Workflow("ImageFanout", { workflowName: name, className: "ImageFanoutWorkflow", scriptName: name, concurrency: { limit: 4 } })
  const worker = yield* Cloudflare.Worker("Worker", {
    name, workersDev: true,
    entrypoints: { GitCheckoutOutbound: {} },
    main: fileURLToPath(new URL("./src/worker.ts", import.meta.url)),
    compatibility: { date: "2026-10-07", flags: ["nodejs_compat"] },
    observability: { enabled: true, headSamplingRate: 1 },
    env: {
      WorkspaceContainer: Cloudflare.DurableObject("WorkspaceContainer", { storage: "sqlite", containers: [workspace] }),
    },
  })
  yield* worker.bind("ImageFanoutWorkflow", { bindings: [{ type: "workflow", name: "ImageFanoutWorkflow", workflowName: name, className: "ImageFanoutWorkflow" }] })
  yield* workflow.bind("host", { scriptName: worker.workerName, versionId: worker.versionId })
  return { url: worker.url }
}))
