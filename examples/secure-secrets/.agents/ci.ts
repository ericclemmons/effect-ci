import * as CI from "effect-ci"

import * as actions from "./ci/actions.ts"

const workflow = CI.on(["Push", "PullRequest", "MergeQueue"], actions.authenticate)

export default workflow
