import * as CI from "@effect-ci/ci"

import { build } from "./ci/actions.ts"

const workflow = CI.workflow("node-pnpm", function* () {
  const { type, ref } = yield* CI.WorkflowEvent

  if (
    type === "pull_request" ||
    (type === "push" && ref === "refs/heads/main") ||
    type === "workflow_dispatch" // effect-ci run
  ) {
    return yield* build()
  }
})

export default workflow
export { lint, test, build } from "./ci/actions.ts"
