import * as CI from "@effect-ci/ci"

import * as steps from "./ci/actions.ts"

const workflow = CI.on({ Push: steps.deploy, PullRequest: steps.deploy, MergeQueue: steps.test })

export default workflow
