import * as CI from "@effect-ci/ci"

import * as actions from "./ci/actions.ts"

export default CI.workflow("cloudflare-runner", function* ({ event }) {
  const main = CI.Event.$is("Push")(event) && event.ref === "refs/heads/main"

  if (CI.Event.$is("PullRequest")(event) || CI.Event.$is("Dispatch")(event) || main) {
    yield* actions.build()
  }
})
