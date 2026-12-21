import * as CI from "@effect-ci/ci"

import * as actions from "./ci/actions.ts"

const workflow = CI.on({
  Push: () => CI.when(CI.Condition.ref("refs/heads/main"), actions.deploy),
  PullRequest: () => actions.deploy,
  Dispatch: () => actions.deploy,
})

export default workflow
