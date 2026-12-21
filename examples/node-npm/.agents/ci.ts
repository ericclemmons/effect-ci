import * as CI from "@effect-ci/ci"

import { install } from "./ci/actions.ts"

export default CI.on({
  Push: run,
  PullRequest: run,
  MergeQueue: run,
})

function* run() {
  const workspace = yield* install()
  yield* CI.step("lint", workspace.exec("npm run lint"))
  yield* CI.step("test", workspace.exec("npm test"))
  return yield* CI.step("build", workspace.exec("npm run build"))
}

