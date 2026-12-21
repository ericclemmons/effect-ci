import * as CI from "@effect-ci/ci"

import * as actions from "./ci/actions.ts"

const workflow = CI.on({
  Push: () => actions.authenticate,
  PullRequest: () => actions.authenticate,
  MergeQueue: () => actions.authenticate,
})

export default workflow
