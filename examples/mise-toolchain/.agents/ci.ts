import * as CI from "@effect-ci/ci"
import * as LocalContainer from "@effect-ci/local-container"

import * as actions from "./ci/actions.ts"

function* checks() {
  yield* actions.verifyNode

  return yield* actions.verifyPython
}

const workflow = CI.on({
  Push: checks,
  PullRequest: checks,
  MergeQueue: checks,
})

export const local = ({ root }: { readonly root: string }) => LocalContainer.makeRunner({
  image: "ghcr.io/jdx/mise:2026.9.11-debian",
  root,
})

export default workflow
