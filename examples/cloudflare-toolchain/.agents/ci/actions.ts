import * as CI from "@effect-ci/ci"

export const checkout = CI.action("checkout", function* () {
  const source = yield* CI.Source

  return function* () {
    const workspace = yield* source.checkout()

    return workspace.directory("app")
  }
})

export const build = CI.action("build python package", () => function* () {
  const workspace = yield* checkout()

  return yield* workspace.exec("python3 -m build --no-isolation")
})
