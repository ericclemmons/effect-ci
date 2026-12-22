import * as CI from "@effect-ci/ci"
import * as actions from "./ci/actions.ts"

export default CI.on(["Push", "MergeQueue"], actions.authenticate)
