import * as CI from "@effect-ci/ci"

import * as actions from "./ci/actions.ts"

const workflow = CI.workflow("dependency-aware-reruns", function* () {
  const [, , workspace] = yield* CI.all(
    [actions.lint(), CI.optional(actions.format()), actions.build()],
    { concurrency: "unbounded" },
  )
  return workspace
})

export default workflow
