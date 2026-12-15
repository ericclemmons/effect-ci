import * as CI from "@effect-ci/ci"

import * as actions from "./ci/actions.ts"

export default CI.workflow("cloudflare-runner", function* ({ event }) {
  const main = event._tag === "Push" && event.ref === "refs/heads/main"

  if (event._tag === "PullRequest" || event._tag === "Dispatch" || main) {
    yield* actions.build()
  }
})
