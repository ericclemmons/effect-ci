import * as CI from "@effect-ci/ci"
import * as Effect from "effect/Effect"

class ActionsError extends Error {
  readonly _tag = "ActionsError"
}

const checkout = CI.step("checkout", function* () {
  const source = yield* CI.Source
  return yield* source.checkout()
})

export const verify = CI.step("verify R2 source", function* () {
  const workspace = yield* checkout
  if ((yield* workspace.readFile("source.txt"))?.trim() !== "source from r2") {
    return yield* Effect.fail(new ActionsError("R2 source was not materialized"))
  }
}).pipe(CI.check)
