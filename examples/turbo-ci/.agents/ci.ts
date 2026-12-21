import * as CI from "@effect-ci/ci"

const checkout = CI.step("checkout", function* () {
  const source = yield* CI.Source
  return (yield* source.checkout()).directory("app")
})

const install = CI.step("install", function* () {
  const workspace = yield* checkout
  return yield* workspace.exec("npm ci")
})

export const check = CI.step("Turbo CI", function* () {
  const workspace = yield* install
  return yield* workspace.exec("npm run check")
})

export default CI.on({
  Push: () => check,
  MergeQueue: () => check,
})
