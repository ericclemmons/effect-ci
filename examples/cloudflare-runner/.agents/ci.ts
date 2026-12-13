import * as CI from "@effect-ci/ci"

import * as actions from "./ci/actions.ts"

export default CI.workflow("cloudflare-runner", function* () {
  const { type, ref } = yield* CI.WorkflowEvent

  if (type === "pull_request" || (type === "push" && ref === "refs/heads/main")) {
    return yield* actions.build()
  }

  if (type === "workflow_dispatch" && !ref) return yield* actions.build()
})
