import * as CI from "@effect-ci/ci"

import * as actions from "./ci/actions.ts"

interface Parameters {
  readonly offline?: boolean
}

export default CI.workflow("package-manager-cache", function* ({ event }) {
  const parameters = (event.raw.payload ?? {}) as Parameters

  return yield* actions.verify(
    parameters.offline === undefined ? {} : { offline: parameters.offline },
  )
})
