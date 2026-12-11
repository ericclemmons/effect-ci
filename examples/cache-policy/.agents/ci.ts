import * as CI from "@effect-ci/ci"

import * as actions from "./ci/actions.ts"

const workflow = CI.workflow("cache-policy", function* () {
  return yield* actions.verify()
})

export default workflow
