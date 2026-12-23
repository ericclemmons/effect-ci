import * as CI from "effect-ci"

import * as actions from "./ci/actions.ts"

export default CI.on({
  Dispatch: actions.deploy,
  MergeQueue: actions.build,
})
