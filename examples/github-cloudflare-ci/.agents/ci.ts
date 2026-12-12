import * as CI from "@effect-ci/ci"

import * as actions from "./ci/actions.ts"

export default CI.workflow("github-cloudflare-ci", function* () {
  return yield* actions.build()
})
