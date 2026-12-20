import * as CI from "@effect-ci/ci"
import * as actions from "./actions.ts"

const test = CI.step("test", function* () {
  const source = yield* CI.Source
  const workspace = yield* source.checkout()
  return yield* workspace.exec("echo test")
})

export default CI.workflow("conditional-deploy-event", function* ({ event }) {
  yield* test

  // Plain JavaScript. `ci plan` still prints the condition under deploy.
  if (CI.Event.$is("Push")(event) && event.branch === "main") {
    yield* actions.deploy
  }
})
