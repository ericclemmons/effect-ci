import * as CI from "@effect-ci/ci"

export const checkout = CI.step("checkout", function* () {
  const source = yield* CI.Source

  return yield* source.checkout()
})

export const bunVersion = CI.step("bun version", function* () {
  const workspace = yield* checkout

  return yield* workspace.exec("bun --version")
})

export const runWithBun = CI.step("run with bun", function* () {
  const workspace = yield* bunVersion

  return yield* workspace.exec("bun hello.ts")
})
