import * as CI from "@effect-ci/ci"

import { install } from "./ci/actions.ts"

const workflow = CI.workflow("node-npm", function* () {
  const { type, ref, source } = yield* CI.WorkflowEvent

  const local = type === "workflow_dispatch" && !ref && source?.kind === "local"
  if (type === "pull_request" || (type === "push" && ref === "refs/heads/main") || local) {
    return yield* run()
  }
})

function* run() {
  const workspace = yield* install()
  yield* CI.step("lint", workspace.exec("npm run lint"))
  yield* CI.step("test", workspace.exec("npm test"))
  return yield* CI.step("build", workspace.exec("npm run build"))
}

export default workflow
