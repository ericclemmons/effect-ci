import * as CI from "@effect-ci/ci"

import * as actions from "./ci/actions.ts"

const workflow = CI.on({
  Push: () => actions.flaky,
  PullRequest: () => actions.flaky,
  MergeQueue: () => actions.flaky,
})

export default workflow
