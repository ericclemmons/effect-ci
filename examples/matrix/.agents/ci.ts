import * as CI from "@effect-ci/ci"
import { checks } from "./ci/actions.ts"

export default CI.on(["Push", "PullRequest", "MergeQueue"], CI.all(checks))
