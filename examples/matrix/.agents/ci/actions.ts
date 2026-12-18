import * as CI from "@effect-ci/ci"

export const checkout = CI.step("checkout", function* () {
  const source = yield* CI.Source
  const workspace = yield* source.checkout()
  return workspace.directory("app")
})

// A Cartesian product: every locale runs with every currency.
export const checks = ["en-US", "de-DE"].flatMap((locale) =>
  ["USD", "EUR"].map((currency) => CI.step<void>(
    `test ${locale} ${currency}`,
    function* () {
      const workspace = yield* checkout
      yield* workspace.exec(`node verify.mjs ${locale} ${currency}`)
    },
  )),
)
