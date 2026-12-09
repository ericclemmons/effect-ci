import * as CI from "@effect-ci-testbed/ci"

import * as actions from "./actions.ts"

const workflow = CI.workflow("custom-container-image", function* () {
  yield* CI.Image("./.cloudflare/ci/Dockerfile")

  return yield* CI.when(
    CI.Condition.event("pull_request", "push", "workflow_dispatch"),
    actions.publishImage(),
  )
})

export default workflow
