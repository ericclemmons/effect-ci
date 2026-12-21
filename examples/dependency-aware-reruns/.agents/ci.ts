import * as CI from "@effect-ci/ci"

import * as actions from "./ci/actions.ts"

const workflow = CI.on({
  Push: () => CI.all([actions.lint, CI.optional(actions.format), actions.build]),
  MergeQueue: () => CI.all([actions.lint, CI.optional(actions.format), actions.build]),
})

export default workflow
