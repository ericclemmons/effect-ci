import * as CI from "@effect-ci/ci"

import * as actions from "./ci/actions.ts"

const workflow = CI.on({
  Push: actions.deploy.pipe(CI.when(CI.Condition.ref("refs/heads/main"))),
  PullRequest: actions.deploy,
  MergeQueue: actions.build,
  Dispatch: actions.deploy,
})

export default workflow
