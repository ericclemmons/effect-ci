import * as CI from "@effect-ci/ci"

const test = CI.step("test", function* () {
  const w = yield* (yield* CI.Source).checkout()
  yield* w.exec("node check.mjs --absent")
  yield* CI.env("DEMO_KEY")
  yield* w.exec("node check.mjs")
})

export default CI.on({
  Push: () => test,
  MergeQueue: () => test,
})
