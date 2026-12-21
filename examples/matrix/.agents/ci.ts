import * as CI from "@effect-ci/ci"
import { checks } from "./ci/actions.ts"

export default CI.on({
  Push: () => CI.all(checks.map((check) => check)),
  PullRequest: () => CI.all(checks.map((check) => check)),
  MergeQueue: () => CI.all(checks.map((check) => check)),
})
