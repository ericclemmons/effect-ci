import * as CI from "@effect-ci/ci"
import * as Config from "effect/Config"

const test = CI.step("test", function* () {
  const w = yield* (yield* CI.Source).checkout()
  yield* w.exec("node check.mjs --absent")
  yield* w.exec("node check.mjs").pipe(CI.env({ DEMO_KEY: Config.Redacted("DEMO_KEY") }))
})

export default CI.on({
  Push: () => test,
  MergeQueue: () => test,
})
