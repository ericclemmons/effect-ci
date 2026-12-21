import * as CI from "@effect-ci/ci"

import * as actions from "./ci/actions.ts"

interface Parameters {
  readonly offline?: boolean
}

const verify = ({ raw }: CI.Event) => {
  const parameters = (raw.payload ?? {}) as Parameters

  return actions.verify(
    parameters.offline === undefined ? {} : { offline: parameters.offline },
  )
}

export default CI.on({
  Push: verify,
  PullRequest: verify,
  MergeQueue: verify,
  Dispatch: verify,
})
