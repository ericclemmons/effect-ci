import * as CI from "@effect-ci/ci"

export const test = CI.step("test", function* () {
  const source = yield* CI.Source

  const workspace = yield* source.checkout()
  const node = yield* CI.Toolchain.node(workspace)

  yield* node.exec("node --test")
}).pipe(CI.check)
