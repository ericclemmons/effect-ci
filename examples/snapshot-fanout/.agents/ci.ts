import * as CI from "@effect-ci/ci"

import * as actions from "./ci/actions.ts"

export { local } from "./ci/local.ts"
export { left, right } from "./ci/actions.ts"

const workflow = CI.on({
  Push: () => CI.all([actions.left, actions.right]),
  PullRequest: () => CI.all([actions.left, actions.right]),
  MergeQueue: () => CI.all([actions.left, actions.right]),
})

export default workflow
