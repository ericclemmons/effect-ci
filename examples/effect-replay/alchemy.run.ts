// Deploys the replay bench Worker (personal account, *.ericclemmons.workers.dev):
// one Workflow that builds the toolchain image or replays one Effect commit, the
// workspace Container class (standard-4) and the ARTIFACTS binding.
//   cd examples/effect-replay && pnpm exec alchemy deploy --stage effect-replay-bench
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

const name = "effect-replay-bench"

export default Alchemy.Stack("EffectReplayBench", {
  providers: Providers.providers,
  state: localState().pipe(Layer.provide(passphraseEncryption()), Layer.orDie),
}, Effect.gen(function* () {
  // No image here: runs start the managed image (builder) or the digest the image run pushed.
  const workspace = Cloudflare.Container("workspace", { schedulingPolicy: "durable_object" })
  const workflow = yield* Providers.Workflow("Replay", { workflowName: name, className: "ReplayWorkflow", scriptName: name, concurrency: { limit: 2 } })
  const worker = yield* Cloudflare.Worker("Worker", {
    name, workersDev: true,
    entrypoints: { GitCheckoutOutbound: {} },
    main: fileURLToPath(new URL("./src/worker.ts", import.meta.url)),
    compatibility: { date: "2026-10-07", flags: ["nodejs_compat"] },
    observability: { enabled: true, headSamplingRate: 1 },
    env: {
      WorkspaceContainer: Cloudflare.DurableObject("WorkspaceContainer", { storage: "sqlite", containers: [workspace] }),
      ARTIFACTS: Cloudflare.Artifacts.Namespace("Artifacts", { namespace: "effect-replay" }),
      REPLAY_REPOSITORY: "effect",
      // Each job's result line and failure tail, which scripts/replay.ts reads.
      REPLAY_LOGS: yield* Cloudflare.KV.Namespace("ReplayLogs", { title: "effect-replay-bench-logs" }),
    },
  })
  yield* worker.bind("ReplayWorkflow", { bindings: [{ type: "workflow", name: "ReplayWorkflow", workflowName: name, className: "ReplayWorkflow" }] })
  yield* workflow.bind("host", { scriptName: worker.workerName, versionId: worker.versionId })
  return { url: worker.url }
}))
