import * as CI from "@effect-ci/ci"

const checkout = CI.step("checkout", function* () {
  const source = yield* CI.Source

  return yield* source.checkout()
})

export const deploy = CI.step("deploy", function* () {
  const workspace = yield* checkout

  return yield* workspace.exec("echo deploy")
})

export const test = CI.step("test", function* () {
  const workspace = yield* checkout

  return yield* workspace.exec("echo test")
})
