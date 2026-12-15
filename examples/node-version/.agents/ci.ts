import * as CI from "@effect-ci/ci"
import * as LocalContainer from "@effect-ci/local-container"

import { test } from "./ci/actions.ts"

export default CI.workflow("node-version", function* ({ event }) {
  const main = CI.Event.$is("Push")(event) && event.ref === "refs/heads/main"

  if (CI.Event.$is("PullRequest")(event) || CI.Event.$is("Dispatch")(event) || main) {
    yield* test()
  }
})

export const local = ({ root }: { readonly root: string }) => LocalContainer.makeRunner({
  image: "ghcr.io/jdx/mise:2026.9.11-debian",
  root,
})

export { test }
