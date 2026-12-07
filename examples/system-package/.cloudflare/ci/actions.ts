import * as CI from "@effect-ci-testbed/ci"

export const checkout = CI.action("checkout", function* () {
  const source = yield* CI.Source

  return () => source.checkout()
})

export const installImageMagick = CI.action("install imagemagick", () => function* () {
  const workspace = yield* checkout()

  return yield* workspace.exec(
    "apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install --yes --no-install-recommends imagemagick",
    { cache: false },
  )
})

export const verifyImageMagick = CI.action("verify imagemagick", () => function* () {
  const workspace = yield* installImageMagick()

  return yield* workspace.exec("convert -version | grep --fixed-strings ImageMagick")
})
