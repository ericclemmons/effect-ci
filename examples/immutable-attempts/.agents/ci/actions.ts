import * as CI from "@effect-ci/ci"

export const checkout = CI.step("checkout", function* () {
  const source = yield* CI.Source

  return yield* source.checkout()
})

export const install = CI.step("install", function* () {
  const workspace = yield* checkout

  return yield* workspace.exec("echo install")
})

export const lint = CI.step("lint", function* () {
  const workspace = yield* install

  return yield* workspace.exec("echo lint")
})

export const format = CI.step("format", function* () {
  const workspace = yield* install

  return yield* workspace.exec("echo format")
})

export const test = CI.step("test", function* () {
  const workspace = yield* install

  return yield* workspace.exec("echo test")
})

export const build = CI.step("build", function* () {
  const workspace = yield* test

  return yield* workspace.exec("echo build")
})
