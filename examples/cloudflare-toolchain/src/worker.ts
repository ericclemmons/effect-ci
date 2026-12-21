import * as Cloudflare from "@effect-ci/cloudflare"

import workflow from "../.agents/ci.ts"

export { WorkspaceContainer } from "@effect-ci/cloudflare"

export default {
  fetch() {
    return new Response("Effect CI Python toolchain runner")
  },
}

export const EffectCIWorkflow = Cloudflare.workflowEntrypoint(workflow, {
  // The image cloudflare.config.ts builds from .agents/Dockerfile.
  container: { image: "workspace" },
  root: "examples/cloudflare-toolchain",
})
