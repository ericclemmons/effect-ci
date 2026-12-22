import * as CI from "@effect-ci/ci"

import * as actions from "./ci/actions.ts"

function* runWithBun() {
  yield* CI.image(new URL("./ci/Dockerfile", import.meta.url))

  return yield* actions.runWithBun
}

const workflow = CI.on({
  Push: function* () {
    yield* CI.image(new URL("./ci/Dockerfile", import.meta.url))

    return yield* actions.runWithBun.pipe(CI.when(CI.Condition.ref("refs/heads/main")))
  },
  PullRequest: runWithBun,
  MergeQueue: runWithBun,
  Dispatch: runWithBun,
})

export default workflow
