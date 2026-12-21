import * as CI from "@effect-ci/ci"

import * as actions from "./ci/actions.ts"

export const requested = CI.Condition.event("deploy_hook", "deployment")

const workflow = CI.on({
  Push: () => CI.when(requested, actions.deploy),
  PullRequest: () => CI.when(requested, actions.deploy),
  Other: () => CI.when(requested, actions.deploy),
})

export default workflow
