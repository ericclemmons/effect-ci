import * as CI from "@effect-ci/ci"

export const test = CI.check("test", function* () {
  const source = yield* CI.Source

  return function* () {
    const workspace = yield* source.checkout()
    const node = yield* CI.Toolchain.node(workspace)

    yield* node.exec("node --test")
  }
})
