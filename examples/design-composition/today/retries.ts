import * as CI from "@effect-ci/ci"

export const workspace = CI.step("install", function* () {
  const source = yield* CI.Source
  const checkout = yield* source.checkout()

  return yield* checkout.exec("echo install")
})

export const flaky = CI.step("flaky", function* () {
  const ready = yield* workspace
  const attempt = yield* CI.Attempt

  yield* ready.exec(`echo attempt ${attempt} && test ${attempt} -ge 2`)
}, { retries: { limit: 2, delay: 0 } })

export default CI.workflow("probe", function* () {
  yield* flaky
})
