import * as CI from "@effect-ci/ci"

import * as actions from "./actions.ts"

const workflow = CI.workflow("customize-container", function* () {
  yield* CI.image(new URL("./Dockerfile", import.meta.url))

  return yield* CI.when(
    CI.Condition.event("pull_request", "push", "workflow_dispatch"),
    actions.runWithBun(),
  )
})

export default workflow
