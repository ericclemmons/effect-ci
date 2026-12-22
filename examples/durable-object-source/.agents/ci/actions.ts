import * as CI from "@effect-ci/ci"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"

class SourceMissing extends Schema.TaggedError<SourceMissing>()("SourceMissing", { message: Schema.String }) {}

const checkout = CI.step("checkout", function* () {
  const source = yield* CI.Source
  return yield* source.checkout()
})

export const verify = CI.step("verify Durable Object source", function* () {
  const workspace = yield* checkout
  if ((yield* workspace.readFile("source.txt"))?.trim() !== "source from durable object") {
    return yield* new SourceMissing({ message: "Durable Object source was not materialized" })
  }
})
