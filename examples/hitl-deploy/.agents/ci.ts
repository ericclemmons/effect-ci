import * as CI from "@effect-ci/ci"

import * as actions from "./ci/actions.ts"

export default CI.workflow("hitl-deploy", function* ({ event }) {
  if (event.type === "workflow_dispatch") {
    return yield* actions.deploy()
  }
})
