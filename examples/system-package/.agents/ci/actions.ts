import * as CI from "@effect-ci/ci"

export const checkout = CI.step("checkout", function* () {
  const source = yield* CI.Source

  return yield* source.checkout()
})

export const verifyImageMagick = CI.step("verify imagemagick", function* () {
  const workspace = yield* checkout

  return yield* workspace.exec("convert -version | grep --fixed-strings ImageMagick")
})
