import * as CI from "@effect-ci/ci"

export const checkout = CI.action("checkout", function* () {
  const source = yield* CI.Source

  return () => source.checkout
})

export const installImageMagick = CI.action("install imagemagick", () => function* () {
  const workspace = yield* checkout()

  return yield* workspace.exec(
    's=; [ "$(id -u)" = 0 ] || s=sudo; $s apt-get update && $s env DEBIAN_FRONTEND=noninteractive apt-get install --yes --no-install-recommends imagemagick',
    { cache: false },
  )
})

export const verifyImageMagick = CI.action("verify imagemagick", () => function* () {
  const workspace = yield* installImageMagick()

  return yield* workspace.exec("convert -version | grep --fixed-strings ImageMagick")
})
