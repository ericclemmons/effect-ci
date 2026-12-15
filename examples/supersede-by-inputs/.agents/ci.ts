import * as CI from "@effect-ci/ci"

export const schedule = "0 3 * * *"

export const checkout = CI.action("checkout", function* () {
  const source = yield* CI.Source

  return () => source.checkout()
})

// Reads only a/. Nothing declares that: effect-ci traces the files it reads.
export const checkA = CI.action("check-a", () => function* () {
  const workspace = yield* checkout()

  return yield* workspace.exec("node check.mjs a")
})

// Reads only b/.
export const checkB = CI.action("check-b", () => function* () {
  const workspace = yield* checkout()

  return yield* workspace.exec("node check.mjs b")
})

export default CI.workflow("supersede-by-inputs", () =>
  CI.all([checkA(), checkB()], { concurrency: "unbounded" }))
