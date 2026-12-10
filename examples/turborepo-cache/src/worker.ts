import * as Cloudflare from "@effect-ci/cloudflare"

import workflow from "../.cloudflare/ci/workflow.ts"

export { WorkspaceContainer } from "@effect-ci/cloudflare"

export default {
  fetch() {
    return new Response("Effect CI Turborepo cache example")
  },
}

export const EffectCIWorkflow = Cloudflare.workflowEntrypoint(workflow, {
  container: { image: "workspace" },
  root: "examples/turborepo-cache",
  reuseWorkspace: false,
})
