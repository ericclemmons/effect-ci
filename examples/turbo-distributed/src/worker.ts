import * as Cloudflare from "@effect-ci/cloudflare"
import workflow from "../.cloudflare/ci/workflow.ts"

export { WorkspaceContainer } from "@effect-ci/cloudflare"

export const EffectCIWorkflow = Cloudflare.workflowEntrypoint(workflow, {
  container: { image: "workspace" },
  root: "examples/turbo-distributed",
  reuseWorkspace: false,
})

export default {
  fetch() {
    return new Response("Effect CI native Turbo graph fan-out prototype")
  },
}
