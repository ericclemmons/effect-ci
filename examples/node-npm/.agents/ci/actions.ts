import * as CI from "@effect-ci/ci"

export const install = function* () {
  const source = yield* CI.Source
  const workspace = yield* CI.step("checkout", source.checkout())
  return yield* CI.step("install", workspace.exec("npm ci", { cache: false }))
}
