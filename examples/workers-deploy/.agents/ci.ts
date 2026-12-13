import * as CI from "@effect-ci/ci"

import * as actions from "./ci/actions.ts"

const workflow = CI.workflow("workers-deploy", function* () {
  return yield* CI.when(
    CI.Condition.any(
      CI.Condition.event("pull_request", "workflow_dispatch"),
      CI.Condition.all(CI.Condition.event("push"), CI.Condition.ref("refs/heads/main")),
    ),
    actions.deploy(),
  )
})

export default workflow
