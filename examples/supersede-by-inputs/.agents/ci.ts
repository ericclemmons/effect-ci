import * as CI from "@effect-ci/ci"

export const schedule = "0 3 * * *"

export const checkout = CI.step("checkout", function* () {
  const source = yield* CI.Source

  return yield* source.checkout()
})

// Reads only a/. Nothing declares that: effect-ci traces the files it reads.
export const checkA = CI.step("check-a", function* () {
  const workspace = yield* checkout

  return yield* workspace.exec("node check.mjs a")
})

// Reads only b/.
export const checkB = CI.step("check-b", function* () {
  const workspace = yield* checkout

  return yield* workspace.exec("node check.mjs b")
})

export default CI.on({
  Push: () => CI.all([checkA, checkB]),
  MergeQueue: () => CI.all([checkA, checkB]),
})
