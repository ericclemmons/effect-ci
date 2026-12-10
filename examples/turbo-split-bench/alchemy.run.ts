// Deploys the benchmark Worker: one Workflow that runs any mode, the workspace
// Container class (Cloudflare-managed image, standard-4) and a Turbo remote cache.
//   cd examples/turbo-split-bench && pnpm exec alchemy deploy --stage turbo-split-bench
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

const name = "turbo-split-bench"

export default Alchemy.Stack("TurboSplitBench", {
  providers: Providers.providers,
  state: localState().pipe(Layer.provide(passphraseEncryption()), Layer.orDie),
}, Effect.gen(function* () {
  const workspace = Cloudflare.Container("workspace", { schedulingPolicy: "durable_object" })
  const workflow = yield* Providers.Workflow("Bench", { workflowName: name, className: "BenchWorkflow", scriptName: name, concurrency: { limit: 4 } })
  const worker = yield* Cloudflare.Worker("Worker", {
    name, workersDev: true,
    main: fileURLToPath(new URL("./src/worker.ts", import.meta.url)),
    compatibility: { date: "2026-10-07", flags: ["nodejs_compat"] },
    observability: { enabled: true, headSamplingRate: 1 },
    env: {
      WorkspaceContainer: Cloudflare.DurableObject("WorkspaceContainer", { storage: "sqlite", containers: [workspace] }),
      TurboCache: Cloudflare.DurableObject("TurboCache", { storage: "sqlite" }),
    },
  })
  yield* worker.bind("BenchWorkflow", { bindings: [{ type: "workflow", name: "BenchWorkflow", workflowName: name, className: "BenchWorkflow" }] })
  yield* workflow.bind("host", { scriptName: worker.workerName, versionId: worker.versionId })
  return { url: worker.url }
}))
