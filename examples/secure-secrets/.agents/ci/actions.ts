import * as CI from "@effect-ci/ci"
import * as Redacted from "effect/Redacted"

export const authenticate = CI.step(
  "authenticate registry",
  function* () {
    return yield* CI.secret("GITHUB_TOKEN")
  },
)
