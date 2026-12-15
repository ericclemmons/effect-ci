import * as CI from "@effect-ci/ci"

export default CI.workflow("ci", function* () {
  yield* CI.step("test", function* () {
    const w = yield* (yield* CI.Source).checkout()
    yield* w.exec("node check.mjs --absent", { cache: false })
    yield* CI.env("DEMO_KEY")
    yield* w.exec("node check.mjs", { cache: false })
  })
})
