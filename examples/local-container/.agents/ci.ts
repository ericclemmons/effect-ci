import * as CI from "@effect-ci/ci"
import * as LocalContainer from "@effect-ci/local-container"

import * as actions from "./ci/actions.ts"

function* checks() {
  yield* actions.verifyContainer

  return yield* actions.test
}

const workflow = CI.on({
  Push: checks,
  PullRequest: checks,
  MergeQueue: checks,
})

export const local = ({ root }: { readonly root: string }) =>
  LocalContainer.makeRunner({ image: "node:24-bookworm", root })

export default workflow
