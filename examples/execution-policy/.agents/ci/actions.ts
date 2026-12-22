import * as CI from "@effect-ci/ci"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"

class Flaky extends Schema.TaggedError<Flaky>()("Flaky", { attempt: Schema.Int }) {
  override get message() {
    return `transient failure ${this.attempt}`
  }
}

let attempts = 0

export const resetAttempts = (): void => {
  attempts = 0
}

export const attemptCount = (): number => attempts

export const flaky = CI.step("flaky", function* () {
  attempts++

  const attempt = yield* CI.Attempt
  if (attempt < 3) {
    return yield* new Flaky({ attempt })
  }
}).pipe(CI.retry({ times: 2 }))

export const slow = CI.step("slow", () =>
  Effect.sleep("100 millis").pipe(Effect.asVoid)).pipe(CI.timeout(5))

const checkout = CI.step("timeout checkout", function* () {
  const source = yield* CI.Source

  return yield* source.checkout()
})

export const hangingCommand = CI.step("hanging command", function* () {
  const workspace = yield* checkout

  return yield* workspace.exec("sleep 10")
}).pipe(CI.timeout(25))
