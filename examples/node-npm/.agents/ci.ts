import * as CI from "@effect-ci/ci"

import { install } from "./ci/actions.ts"

export default CI.workflow("node-npm", function* ({ event }) {
  const main = event._tag === "Push" && event.ref === "refs/heads/main"

  if (event._tag === "PullRequest" || event._tag === "Dispatch" || main) {
    yield* run()
  }
})

function* run() {
  const workspace = yield* install()
  yield* CI.step("lint", workspace.exec("npm run lint"))
  yield* CI.step("test", workspace.exec("npm test"))
  return yield* CI.step("build", workspace.exec("npm run build"))
}

