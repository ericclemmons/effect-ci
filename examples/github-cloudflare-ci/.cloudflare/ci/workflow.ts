import * as CI from "@effect-ci/ci"

import * as actions from "./actions.ts"

export default CI.workflow("github-cloudflare-ci", function* () {
  return yield* actions.build()
})
