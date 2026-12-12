import * as CI from "@effect-ci/ci"

import * as actions from "./ci/actions.ts"

const workflow = CI.workflow("dynamic-worker-checks", function* () {
  return yield* actions.format()
})

export default workflow
