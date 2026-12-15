import * as CI from "@effect-ci/ci"
import * as LocalContainer from "@effect-ci/local-container"

import * as actions from "./ci/actions.ts"

export default CI.workflow("cloudflare-toolchain", function* ({ event }) {
  const main = event._tag === "Push" && event.ref === "refs/heads/main"

  if (event._tag === "PullRequest" || event._tag === "Dispatch" || main) {
    yield* build()
  }
})

function* build() {
  // A Worker runner has no import.meta.url; wrangler.jsonc names the same Dockerfile.
  if (import.meta.url) yield* CI.image(new URL("./Dockerfile", import.meta.url))
  return yield* actions.build()
}

export const local = ({ root }: { readonly root: string }) =>
  LocalContainer.makeRunner({ dockerfile: new URL("./Dockerfile", import.meta.url), root })
