import * as CI from "@effect-ci/ci"

import * as actions from "./ci/actions.ts"

export default CI.on({
  Push: function* () {
    yield* actions.build
    yield* actions.release.pipe(CI.when(CI.Condition.ref("refs/heads/main")))
  },
  MergeQueue: actions.build,
})
