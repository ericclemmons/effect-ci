import * as CI from "@effect-ci-testbed/ci"
import * as Effect from "effect/Effect"

class ActionsError extends Error {
  readonly _tag = "ActionsError"
}

const checkout = CI.action("checkout", function* () {
  const source = yield* CI.Source
  return () => source.checkout
})

export const verify = CI.check("verify R2 source", () => function* () {
  const workspace = yield* checkout()
  if ((yield* workspace.readFile("source.txt"))?.trim() !== "source from r2") {
    return yield* Effect.fail(new ActionsError("R2 source was not materialized"))
  }
})
