import * as CI from "@effect-ci/ci"

export const checkout = CI.step("checkout", function* () {
  const source = yield* CI.Source

  return yield* source.checkout()
})

export const check = CI.step("check", function* () {
  const workspace = yield* checkout

  return yield* workspace.exec("node --check app/index.js")
})
