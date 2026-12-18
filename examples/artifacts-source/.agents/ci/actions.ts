import * as CI from "@effect-ci/ci"
import * as Effect from "effect/Effect"

class ActionsError extends Error {
  readonly _tag = "ActionsError"
}

const checkout = CI.step("checkout", function* () {
  const source = yield* CI.Source
  return yield* source.checkout()
})

export const verify = CI.step("verify Artifacts source", function* () {
  const workspace = yield* checkout
  const contents = yield* workspace.readFile("source.txt")
  if (contents?.trim() !== "source from artifacts") {
    return yield* Effect.fail(new ActionsError("Artifacts source was not materialized"))
  }
}).pipe(CI.check)
