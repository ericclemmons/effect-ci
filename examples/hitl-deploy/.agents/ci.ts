import * as CI from "@effect-ci/ci"

import * as actions from "./ci/actions.ts"

export default CI.workflow("hitl-deploy", function* ({ event }) {
  if (CI.Event.$is("Dispatch")(event)) {
    yield* actions.deploy()
  }
})
