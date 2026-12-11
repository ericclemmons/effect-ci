import * as CI from "@effect-ci/ci"

import * as actions from "./ci/actions.ts"

const workflow = CI.workflow("rollback-compensation", function* () {
  return yield* actions.deploy()
})

export default workflow
