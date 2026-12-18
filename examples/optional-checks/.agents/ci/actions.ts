import * as CI from "@effect-ci/ci"

export const checkout = CI.step("checkout", function* () {
  const source = yield* CI.Source

  return yield* source.checkout()
})

export const install = CI.step("install", function* () {
  const workspace = yield* checkout
  return yield* workspace.exec("npm ci")
})

export const lint = CI.step("lint", function* () {
  const workspace = yield* install

  yield* workspace.exec("npm run lint")
}).pipe(CI.check)

export const format = CI.step("format", function* () {
  const workspace = yield* install

  yield* workspace.exec("npm run format")
}).pipe(CI.check)
