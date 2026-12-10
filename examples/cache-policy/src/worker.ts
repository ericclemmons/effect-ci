import * as Cloudflare from "@effect-ci/cloudflare"

import workflow from "../.cloudflare/ci/workflow.ts"

export { WorkspaceContainer } from "@effect-ci/cloudflare"

export default {
  fetch() {
    return new Response("Effect CI cache-policy example")
  },
}

export const EffectCIWorkflow = Cloudflare.workflowEntrypoint(workflow, {
  container: { image: "workspace" },
  cache: {
    key: "custom-build-cache",
    keyFiles: ["examples/cache-policy/app/src/input.txt"],
    paths: ["examples/cache-policy/app/.cache/build"],
  },
  root: "examples/cache-policy",
})
