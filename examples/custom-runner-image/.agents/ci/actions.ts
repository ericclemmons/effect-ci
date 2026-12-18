import * as CI from "@effect-ci/ci"

export const checkout = CI.step("checkout", function* () {
  const source = yield* CI.Source

  return yield* source.checkout()
})

export const verifyPython = CI.step("verify baked-in python", function* () {
  const workspace = yield* checkout

  yield* workspace.exec("python3 --version")
}).pipe(CI.check)
