import * as CI from "@effect-ci/ci"
import * as actions from "./actions.ts"

const test = CI.step("test", function* () {
  const source = yield* CI.Source
  const workspace = yield* source.checkout()
  return yield* workspace.exec("echo test")
})

export default CI.on({
  Push: function* ({ branch }) {
    yield* test

    // A push to main deploys. A merge-queue check only tests: it has not landed yet.
    if (branch === "main") {
      yield* actions.deploy
    }
  },
  MergeQueue: () => test,
})
