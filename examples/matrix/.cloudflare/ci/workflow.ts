import * as CI from "@effect-ci/ci"
import { checks } from "./actions.ts"

export default CI.workflow("matrix", function* () {
  for (const check of checks) yield* check()
})
