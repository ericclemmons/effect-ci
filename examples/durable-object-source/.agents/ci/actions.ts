import * as CI from "@effect-ci/ci"
import * as Effect from "effect/Effect"

class ActionsError extends Error {
  readonly _tag = "ActionsError"
}

const checkout = CI.step("checkout", function* () {
  const source = yield* CI.Source
  return yield* source.checkout()
})

export const verify = CI.step("verify Durable Object source", function* () {
  const workspace = yield* checkout
  if ((yield* workspace.readFile("source.txt"))?.trim() !== "source from durable object") {
    return yield* Effect.fail(new ActionsError("Durable Object source was not materialized"))
  }
}).pipe(CI.check)
