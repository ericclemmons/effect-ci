import * as CI from "@effect-ci/ci"

import * as steps from "./ci/actions.ts"

const workflow = CI.workflow("rollback-compensation", function* () {
  return yield* steps.deploy
})

export default workflow
