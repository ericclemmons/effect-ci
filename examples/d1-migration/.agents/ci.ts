import * as CI from "@effect-ci/ci"

import * as actions from "./ci/actions.ts"

const workflow = CI.workflow("d1-migration", function* () {
  return yield* CI.when(
    CI.Condition.any(
      CI.Condition.event("PullRequest", "Dispatch"),
      CI.Condition.all(CI.Condition.event("Push"), CI.Condition.ref("refs/heads/main")),
    ),
    actions.deploy(),
  )
})

export default workflow
