import * as CI from "@effect-ci/ci"
import * as actions from "./actions.ts"

const test = CI.step("test", function* () {
  const source = yield* CI.Source
  const workspace = yield* source.checkout()
  return yield* workspace.exec("echo test")
})

export default CI.workflow("conditional-deploy-event", function* ({ event }) {
  yield* test

  // A push or manual run on main. Pull requests and merge-queue checks have another branch.
  if (event.branch === "main") {
    yield* actions.deploy
  }
})
