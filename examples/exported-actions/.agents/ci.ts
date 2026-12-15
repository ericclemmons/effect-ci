import * as CI from "@effect-ci/ci"

import * as actions from "./ci/actions.ts"

export { check } from "./ci/actions.ts"
const workflow = CI.workflow("exported-actions", function* () {
  yield* actions.check()
})

export default workflow
