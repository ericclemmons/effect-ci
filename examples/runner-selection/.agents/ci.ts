import * as CI from "@effect-ci/ci"

import * as actions from "./ci/actions.ts"

const workflow = CI.workflow("runner-selection", function* () {
  return yield* actions.test()
})

export default workflow
