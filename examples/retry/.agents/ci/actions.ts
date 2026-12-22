import * as CI from "@effect-ci/ci"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import * as Schedule from "effect/Schedule"

class Flaky extends Schema.TaggedError<Flaky>()("Flaky", { attempt: Schema.Int }) {
  override get message() {
    return `Simulated transient failure on attempt ${this.attempt}`
  }
}

export const flaky = CI.step("flaky test", function* () {
  const attempt = yield* CI.Attempt
  if (attempt === 1) {
    return yield* new Flaky({ attempt: 1 })
  }
}).pipe(CI.retry({ times: 1, schedule: Schedule.spaced(1000) }))
