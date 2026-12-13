import * as CI from "@effect-ci/ci"

import { install } from "./ci/actions.ts"

const workflow = CI.workflow("node-npm", function* () {
  const { type, ref } = yield* CI.WorkflowEvent

  if (type === "pull_request" || (type === "push" && ref === "refs/heads/main")) {
    return yield* run()
  }

  // A direct `effect-ci run` has no GitHub ref.
  if (type === "workflow_dispatch" && !ref) return yield* run()
})

function* run() {
  const workspace = yield* install()
  yield* CI.step("lint", workspace.exec("npm run lint"))
  yield* CI.step("test", workspace.exec("npm test"))
  return yield* CI.step("build", workspace.exec("npm run build"))
}

export default workflow
