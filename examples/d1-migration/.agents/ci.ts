import * as CI from "@effect-ci/ci"

import * as actions from "./ci/actions.ts"

const workflow = CI.workflow("d1-migration", function* () {
  return yield* CI.when(
    CI.Condition.event("pull_request", "push", "workflow_dispatch"),
    actions.deploy(),
  )
})

export default workflow
