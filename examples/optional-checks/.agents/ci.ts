import * as CI from "@effect-ci/ci"

import * as actions from "./ci/actions.ts"

export default CI.workflow("optional-checks", function* () {
  yield* CI.all([actions.lint(), CI.optional(actions.format())])
})
