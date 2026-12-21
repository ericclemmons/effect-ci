import * as CI from "@effect-ci/ci"
import * as LocalContainer from "@effect-ci/local-container"

import * as actions from "./ci/actions.ts"

export default CI.workflow("cloudflare-toolchain", function* ({ event }) {
  const main = CI.Event.$is("Push")(event) && event.ref === "refs/heads/main"

  if (CI.Event.$is("PullRequest")(event) || CI.Event.$is("Dispatch")(event) || main) {
    yield* build()
  }
})

function* build() {
  // A Worker runner has no import.meta.url; cloudflare.config.ts names the same Dockerfile.
  if (import.meta.url) yield* CI.image(new URL("./Dockerfile", import.meta.url))
  return yield* actions.build
}

export const local = ({ root }: { readonly root: string }) =>
  LocalContainer.makeRunner({ dockerfile: new URL("./Dockerfile", import.meta.url), root })
