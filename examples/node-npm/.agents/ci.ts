import * as CI from "@effect-ci/ci"

import { install } from "./ci/actions.ts"

const workflow = CI.workflow("node-npm", function* () {
  const { type, ref } = yield* CI.WorkflowEvent

  if (
    type === "pull_request" ||
    (type === "push" && ref === "refs/heads/main") ||
    type === "workflow_dispatch" // effect-ci run
  ) {
    const workspace = yield* install()
    yield* CI.step("lint", workspace.exec("npm run lint"))
    yield* CI.step("test", workspace.exec("npm test"))
    return yield* CI.step("build", workspace.exec("npm run build"))
  }
})

export default workflow
