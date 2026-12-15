import * as CI from "@effect-ci/ci"

const workspace = CI.step("install", function* () {
  const source = yield* CI.Source
  const checkout = yield* source.checkout()

  return yield* checkout.exec("echo install")
})

export default CI.workflow("probe2", function* () {
  const approval = yield* CI.Approval
  const ready = yield* workspace

  yield* approval.request({ title: "Ship it?", summary: "ok" })
  yield* CI.step("deploy", ready.exec("echo deploy"))
})
