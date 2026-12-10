import * as CI from "@effect-ci/ci"

import * as actions from "./actions.ts"

const workflow = CI.workflow("dependency-aware-reruns", function* () {
  yield* actions.lint()
  yield* CI.optional(actions.format())

  return yield* actions.build()
})

export default workflow
