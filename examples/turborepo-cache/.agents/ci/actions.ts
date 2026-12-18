import * as CI from "@effect-ci/ci"

export const checkout = CI.step("checkout", function* () {
  const source = yield* CI.Source

  return yield* source.checkout()
})

export const install = CI.step("install", function* () {
  const workspace = yield* checkout

  return yield* workspace.exec("npm --prefix app ci")
})

export const build = CI.step("build", function* () {
  const workspace = yield* install

  return yield* workspace.exec(
    "cd app && npx turbo run build",
  )
})
