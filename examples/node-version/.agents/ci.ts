import * as CI from "@effect-ci/ci"
import * as LocalContainer from "@effect-ci/local-container"

import { verifyNode } from "./ci/actions.ts"

const workflow = CI.workflow("node-version", function* () {
  const { type, ref } = yield* CI.WorkflowEvent

  if (
    type === "pull_request" ||
    (type === "push" && ref === "refs/heads/main") ||
    type === "workflow_dispatch" // effect-ci run
  ) {
    return yield* verifyNode()
  }
})

export const local = ({ root }: { readonly root: string }) => LocalContainer.makeRunner({
  image: "ghcr.io/jdx/mise:2026.9.11-debian",
  root,
})

export default workflow
