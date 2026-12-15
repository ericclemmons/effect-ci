import * as CI from "@effect-ci/ci"

import * as actions from "./ci/actions.ts"

export default CI.workflow("ordered-deploy", function* () {
  yield* CI.when(
    CI.Condition.any(
      CI.Condition.event("pull_request", "workflow_dispatch"),
      CI.Condition.all(CI.Condition.event("push"), CI.Condition.ref("refs/heads/main")),
    ),
    actions.deploy(),
  )
})
