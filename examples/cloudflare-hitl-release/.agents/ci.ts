import * as CI from "@effect-ci/ci"

import * as actions from "./ci/actions.ts"

export default CI.on({
  Push: function* () {
    yield* actions.build
    yield* CI.when(CI.Condition.ref("refs/heads/main"), actions.release)
  },
  MergeQueue: () => actions.build,
})
