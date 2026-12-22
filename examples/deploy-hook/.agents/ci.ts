import * as CI from "@effect-ci/ci"

import * as actions from "./ci/actions.ts"

export const requested = CI.Condition.event("deploy_hook", "deployment")

const workflow = CI.on(["Push", "PullRequest", "Other"], actions.deploy.pipe(CI.when(requested)))

export default workflow
