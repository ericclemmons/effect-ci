// Deploys this example's Worker (personal account, *.ericclemmons.workers.dev): the Workflow
// that runs one commit, the workspace Container class, each branch's coordinator and the
// Artifacts namespace that scripts/cloudflare-proof.ts pushes to.
//   cd examples/supersede-by-inputs && pnpm exec alchemy deploy --stage supersede-by-inputs
import * as Alchemy from "alchemy"
import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Providers from "@effect-ci/alchemy-cloudflare"
import { workflowSchedules } from "@effect-ci/cloudflare/schedule"
import { schedule } from "./.agents/ci.ts"
import { prepareDeployment } from "@effect-ci/app/infrastructure"
import { localState } from "alchemy/State/LocalState"
import { passphraseEncryption } from "alchemy/State/PassphraseEncryption"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { fileURLToPath } from "node:url"

await prepareDeployment()

const name = "effect-ci-supersede"

export default Alchemy.Stack("SupersedeByInputs", {
  providers: Providers.providers,
  state: localState().pipe(Layer.provide(passphraseEncryption()), Layer.orDie),
}, Effect.gen(function* () {
  const workspace = Cloudflare.Container("workspace", { schedulingPolicy: "durable_object" })
  const workflow = yield* Providers.Workflow("Supersede", {
    workflowName: name, className: "SupersedeWorkflow", scriptName: name, concurrency: { limit: 4 },
    ...(process.env.NIGHTLY === "1" ? { schedules: workflowSchedules({ schedule }) } : {}),
  })
  const worker = yield* Cloudflare.Worker("Worker", {
    name, workersDev: true,
    entrypoints: { GitCheckoutOutbound: {} },
    main: fileURLToPath(new URL("./src/worker.ts", import.meta.url)),
    compatibility: { date: "2026-10-07", flags: ["nodejs_compat"] },
    observability: { enabled: true, headSamplingRate: 1 },
    env: {
      WorkspaceContainer: Cloudflare.DurableObject("WorkspaceContainer", { storage: "sqlite", containers: [workspace] }),
      BranchCoordinator: Cloudflare.DurableObject("BranchCoordinator", { storage: "sqlite" }),
      ARTIFACTS: Cloudflare.Artifacts.Namespace("Artifacts", { namespace: name }),
      REPOSITORY: "supersede-by-inputs",
    },
  })
  yield* worker.bind("SupersedeWorkflow", { bindings: [{ type: "workflow", name: "SupersedeWorkflow", workflowName: name, className: "SupersedeWorkflow" }] })
  yield* workflow.bind("host", { scriptName: worker.workerName, versionId: worker.versionId })
  return { url: worker.url }
}))
