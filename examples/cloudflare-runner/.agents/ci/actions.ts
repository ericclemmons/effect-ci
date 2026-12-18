import * as CI from "@effect-ci/ci"

export const checkout = CI.step("checkout", function* () {
  const source = yield* CI.Source

  const workspace = yield* source.checkout()

  return workspace.directory("app")
})

export const install = CI.step("install", function* () {
  const workspace = yield* checkout

  return yield* workspace.exec("npm ci")
})

export const build = CI.step("build", function* () {
  const workspace = yield* install

  return yield* workspace.exec("npm run build")
})
