import * as CI from "@effect-ci/ci"

export const checkout = CI.step("checkout", function* () {
  const source = yield* CI.Source

  return yield* source.checkout()
})

export const build = CI.step("build", function* () {
  const workspace = yield* checkout

  return yield* workspace.exec("node app/build.ts")
})

export const verify = CI.step("verify", function* () {
  const workspace = yield* build

  return yield* workspace.exec("node --test app/build.test.ts")
})
