import * as CI from "@effect-ci/ci"

import * as actions from "./ci/actions.ts"

export default CI.workflow("turborepo-cache", function* () {
  return yield* actions.build()
})
