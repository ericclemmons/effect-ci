import * as CI from "@effect-ci/ci"

export const checkout = CI.step("checkout", function* () {
  const source = yield* CI.Source

  return yield* source.checkout()
})

export const buildImage = CI.step("build user image", function* () {
  const workspace = yield* checkout

  return yield* workspace.exec(
    "docker build --network=host --tag effect-ci-user-image app",
  )
})

export const runImage = CI.step("run user image", function* () {
  const workspace = yield* buildImage

  return yield* workspace.exec(
    "docker run --network=host --rm effect-ci-user-image",
  )
})
