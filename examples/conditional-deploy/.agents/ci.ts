import * as CI from "@effect-ci/ci"

import * as actions from "./ci/actions.ts"

export const production = CI.Condition.all(
  CI.Condition.event("Push"),
  CI.Condition.ref("refs/heads/main"),
)

const deploy = actions.deploy.pipe(CI.when(production))

const workflow = CI.on({ Push: deploy, PullRequest: deploy, MergeQueue: actions.test })

export default workflow
