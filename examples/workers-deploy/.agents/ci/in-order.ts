import * as CI from "@effect-ci/ci"

import { build, test } from "../ci.ts"

function* inOrder() {
  yield* test
  yield* build
}

export default CI.on({
  Push: inOrder,
  MergeQueue: inOrder,
})
