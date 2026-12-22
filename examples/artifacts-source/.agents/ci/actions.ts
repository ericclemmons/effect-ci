import * as CI from "@effect-ci/ci"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"

class SourceMissing extends Schema.TaggedError<SourceMissing>()("SourceMissing", { message: Schema.String }) {}

const checkout = CI.step("checkout", function* () {
  const source = yield* CI.Source
  return yield* source.checkout()
})

export const verify = CI.step("verify Artifacts source", function* () {
  const workspace = yield* checkout
  const contents = yield* workspace.readFile("source.txt")
  if (contents?.trim() !== "source from artifacts") {
    return yield* new SourceMissing({ message: "Artifacts source was not materialized" })
  }
})
