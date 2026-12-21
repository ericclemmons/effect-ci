import * as CI from "@effect-ci/ci"

import * as actions from "./ci/actions.ts"

const workflow = CI.on({
  Push: () => actions.format,
  PullRequest: () => actions.format,
  MergeQueue: () => actions.format,
})

export default workflow
