import * as CI from "@effect-ci/ci"

import * as actions from "./ci/actions.ts"

export { local } from "./ci/local.ts"
export { left, right } from "./ci/actions.ts"

const workflow = CI.workflow("snapshot-fanout", () =>
  CI.all([actions.left(), actions.right()], { concurrency: "unbounded" }))

export default workflow
