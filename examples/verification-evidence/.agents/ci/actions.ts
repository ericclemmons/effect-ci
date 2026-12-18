import * as CI from "@effect-ci/ci"

const checkout = CI.step("verification checkout", function* () {
  const source = yield* CI.Source

  return yield* source.checkout()
})

export const lint = CI.step("verified lint", function* () {
  const workspace = yield* checkout

  yield* workspace.exec("node --check app/index.js")
}).pipe(CI.check)

export const inputsLint = CI.step("squash-safe lint", function* () {
  const workspace = yield* checkout

  yield* workspace.exec("npm run lint")
}).pipe(CI.check)
