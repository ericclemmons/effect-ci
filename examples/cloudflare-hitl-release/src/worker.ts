import * as GitHubCloudflare from "@effect-ci/github-cloudflare"

import workflow from "../.cloudflare/ci/workflow.ts"

export { WorkspaceContainer } from "@effect-ci/github-cloudflare"

export default GitHubCloudflare.worker()
export const EffectCIWorkflow = GitHubCloudflare.workflowEntrypoint(workflow, {
  root: "examples/cloudflare-hitl-release",
})
