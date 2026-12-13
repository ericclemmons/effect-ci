import * as CI from "@effect-ci/ci"

import * as actions from "./ci/actions.ts"

const workflow = CI.workflow("customize-container", function* () {
  yield* CI.image(new URL("./ci/Dockerfile", import.meta.url))

  return yield* CI.when(
    CI.Condition.any(
      CI.Condition.event("pull_request", "workflow_dispatch"),
      CI.Condition.all(CI.Condition.event("push"), CI.Condition.ref("refs/heads/main")),
    ),
    actions.runWithBun(),
  )
})

export default workflow
