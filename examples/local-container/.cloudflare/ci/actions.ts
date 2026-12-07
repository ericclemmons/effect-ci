import * as CI from "@effect-ci-testbed/ci"

export const checkout = CI.action("checkout", function* () {
  const source = yield* CI.Source

  return () => source.checkout()
})

export const install = CI.action("install", () => function* () {
  const workspace = yield* checkout()
  return yield* workspace.exec("npm ci", { cache: false })
})

export const verifyContainer = CI.action("verify container", () => function* () {
  const workspace = yield* install()

  return yield* workspace.exec('test "$(uname -s)" = Linux')
})

export const test = CI.action("test", () => function* () {
  const workspace = yield* install()
  return yield* workspace.exec("npm run test")
})
