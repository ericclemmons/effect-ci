import * as CI from "@effect-ci/ci"

export const verifyContainer = CI.action("verify container", function* () {
  const workspace = yield* CI.workspace
  return () => workspace.exec('test "$(uname -s)" = Linux')
})

export const test = CI.action("test", function* () {
  const workspace = yield* CI.workspace
  return () => workspace.exec("npm run test")
})
