import * as CI from "effect-ci"

import * as actions from "./ci/actions.ts"

export default CI.on(["Push", "PullRequest", "MergeQueue"], actions.build)
