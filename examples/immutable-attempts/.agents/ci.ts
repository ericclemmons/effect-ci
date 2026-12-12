import * as CI from "@effect-ci/ci"

import * as actions from "./ci/actions.ts"

const workflow = CI.workflow("immutable-attempts", function* () {
  const [, , workspace] = yield* CI.all(
    [actions.lint(), CI.optional(actions.format()), actions.build()],
    { concurrency: "unbounded" },
  )
  return workspace
})

export default workflow
