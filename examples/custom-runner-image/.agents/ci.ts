import * as CI from "@effect-ci/ci"

import * as actions from "./ci/actions.ts"

const workflow = CI.workflow("custom-runner-image", function* () {
  return yield* actions.verifyPython()
})

export default workflow
