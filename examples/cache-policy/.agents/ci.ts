import * as CI from "@effect-ci/ci"

import * as actions from "./ci/actions.ts"

const workflow = CI.on({
  Push: () => actions.verify,
  PullRequest: () => actions.verify,
  MergeQueue: () => actions.verify,
})

export default workflow
