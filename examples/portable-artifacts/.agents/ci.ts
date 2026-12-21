import * as CI from "@effect-ci/ci"

import * as actions from "./ci/actions.ts"

const workflow = CI.on({
  Push: () => actions.deploy,
  PullRequest: () => actions.deploy,
  MergeQueue: () => actions.build,
})

export default workflow
