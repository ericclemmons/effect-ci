import * as CI from "@effect-ci/ci"

export const verifyContainer = CI.step("verify container", function* () {
  const workspace = yield* CI.workspace
  return yield* workspace.exec('test "$(uname -s)" = Linux')
})

export const test = CI.step("test", function* () {
  const workspace = yield* CI.workspace
  return yield* workspace.exec("npm run test")
})
