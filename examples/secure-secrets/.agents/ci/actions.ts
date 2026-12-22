import * as CI from "@effect-ci/ci"
import * as Config from "effect/Config"
import * as Redacted from "effect/Redacted"

export const authenticate = CI.step<Redacted.Redacted<string>>(
  "authenticate registry",
  function* () {
    return yield* Config.Redacted("GITHUB_TOKEN")
  },
)
