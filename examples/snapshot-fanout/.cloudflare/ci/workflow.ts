import * as CI from "@effect-ci/ci"

import * as actions from "./actions.ts"

export { local } from "./local.ts"

const workflow = CI.workflow("snapshot-fanout", function* () {
  return yield* CI.parallel([
    actions.left(),
    actions.right(),
  ])
})

export default workflow
