import * as CI from "@effect-ci/ci"

import * as actions from "./actions.ts"

export { local } from "./local.ts"
export { left, right } from "./actions.ts"

const workflow = CI.workflow("snapshot-fanout", () =>
  CI.all([actions.left(), actions.right()], { concurrency: "unbounded" }))

export default workflow
