import * as CI from "@effect-ci/ci"

import * as actions from "./ci/actions.ts"

export default CI.on({
  Push: () => CI.all([actions.lint, CI.optional(actions.format)]),
  PullRequest: () => CI.all([actions.lint, CI.optional(actions.format)]),
  MergeQueue: () => CI.all([actions.lint, CI.optional(actions.format)]),
})
