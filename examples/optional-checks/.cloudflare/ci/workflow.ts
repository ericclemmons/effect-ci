import * as CI from "@effect-ci/ci"

import * as actions from "./actions.ts"

const workflow = CI.workflow("optional-checks", function* () {
  return yield* CI.parallel([
    actions.lint(),
    CI.optional(actions.format()),
  ])
})

export default workflow
