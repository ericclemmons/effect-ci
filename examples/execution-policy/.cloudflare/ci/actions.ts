import * as CI from "@effect-ci-testbed/ci"
import * as Effect from "effect/Effect"

class ActionsError extends Error {
  readonly _tag = "ActionsError"
}

let attempts = 0

export const resetAttempts = (): void => {
  attempts = 0
}

export const attemptCount = (): number => attempts

export const flaky = CI.action<void>("flaky", () => function* () {
  attempts++

  const attempt = yield* CI.Attempt
  if (attempt < 3) {
    return yield* Effect.fail(new ActionsError(`transient failure ${attempt}`))
  }
}, {
  retries: { limit: 2, delay: 0, backoff: "constant" },
})

export const slow = CI.action<void>("slow", () => () =>
  Effect.sleep("100 millis").pipe(Effect.asVoid), {
  timeout: 5,
})

const checkout = CI.action("timeout checkout", function* () {
  const source = yield* CI.Source

  return () => source.checkout
})

export const hangingCommand = CI.action("hanging command", function* () {
  const workspace = yield* checkout()

  return () => workspace.exec("sleep 10")
}, {
  timeout: 25,
})
