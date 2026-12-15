import * as CI from "@effect-ci/ci"

export const checkout = CI.action("checkout", function* () {
  const source = yield* CI.Source

  return () => source.checkout()
})

export const verifyImageMagick = CI.action("verify imagemagick", () => function* () {
  const workspace = yield* checkout()

  return yield* workspace.exec("convert -version | grep --fixed-strings ImageMagick")
})
