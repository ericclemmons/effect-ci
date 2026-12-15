import * as CI from "@effect-ci/ci"

import * as actions from "./ci/actions.ts"

export default CI.workflow("cloudflare-runner", function* ({ event }) {
  const main = CI.Event.is(event, "Push") && event.ref === "refs/heads/main"

  if (CI.Event.is(event, "PullRequest", "Dispatch") || main) {
    yield* actions.build()
  }
})
