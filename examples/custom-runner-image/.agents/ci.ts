import * as CI from "effect-ci"

import * as actions from "./ci/actions.ts"

const workflow = CI.on(["Push", "MergeQueue"], actions.verifyPython)

export default workflow
