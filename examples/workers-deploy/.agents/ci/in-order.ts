import * as CI from "@effect-ci/ci"

import { build, test } from "../ci.ts"

export default CI.workflow("in-order", function* () {
  yield* test()
  yield* build()
})
