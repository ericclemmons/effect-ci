import * as CI from "@effect-ci/ci"

import { build, test } from "../ci.ts"

export const schedule = "0 3 * * *"

export default CI.workflow("nightly", function* () {
  yield* CI.all([test(), build()])
})
