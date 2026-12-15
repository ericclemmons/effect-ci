import * as CI from "@effect-ci/ci"
import * as LocalContainer from "@effect-ci/local-container"

import { test } from "./ci/actions.ts"

export default CI.workflow("node-version", function* ({ event }) {
  const main = event._tag === "Push" && event.ref === "refs/heads/main"

  if (event._tag === "PullRequest" || event._tag === "Dispatch" || main) {
    yield* test()
  }
})

export const local = ({ root }: { readonly root: string }) => LocalContainer.makeRunner({
  image: "ghcr.io/jdx/mise:2026.9.11-debian",
  root,
})

export { test }
