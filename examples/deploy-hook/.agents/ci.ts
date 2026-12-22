import * as CI from "@effect-ci/ci"

import * as actions from "./ci/actions.ts"

export const requested = CI.Condition.event("deploy_hook", "deployment")

const deploy = actions.deploy.pipe(CI.when(requested))

const workflow = CI.on({ Push: deploy, PullRequest: deploy, Other: deploy, MergeQueue: actions.build })

export default workflow
