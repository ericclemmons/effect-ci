import * as CI from "@effect-ci/ci"

import * as actions from "./ci/actions.ts"

export const production = CI.Condition.all(
  CI.Condition.event("push"),
  CI.Condition.ref("refs/heads/main"),
)

const workflow = CI.workflow("conditional-deploy", function* () {
  return yield* CI.when(production, actions.deploy())
})

export default workflow
