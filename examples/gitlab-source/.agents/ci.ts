import * as CI from "@effect-ci/ci"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"

class WrongRevision extends Schema.TaggedError<WrongRevision>()("WrongRevision", { message: Schema.String }) {}

const checkout = CI.step("checkout", function* () {
  const source = yield* CI.Source
  return yield* source.checkout()
})
const verify = CI.step("verify GitLab source", function* () {
  const source = yield* CI.Source
  const workspace = yield* checkout
  if (source.reference?.kind === "git") {
    const revision = source.reference.revision
    if (!/^[a-f0-9]{40}$/.test(revision)) return yield* new WrongRevision({ message: "Immutable Git revision required" })
    yield* workspace.exec(`test "$(git rev-parse HEAD)" = ${revision}`)
  }
  if ((yield* workspace.readFile("VERSION"))?.trim() !== "6.7.0.pre") {
    return yield* new WrongRevision({ message: "Pinned GitLab fixture VERSION mismatch" })
  }
})
export default CI.on(["Push", "MergeQueue"], verify)
