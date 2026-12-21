import * as CI from "@effect-ci/ci"
import * as LocalContainer from "@effect-ci/local-container"

import * as actions from "./ci/actions.ts"

function* verifyImageMagick() {
  // A Worker runner has no import.meta.url; it names its container image itself.
  if (import.meta.url) yield* CI.image(new URL("./Dockerfile", import.meta.url))

  return yield* actions.verifyImageMagick
}

const workflow = CI.on({
  Push: verifyImageMagick,
  PullRequest: verifyImageMagick,
  MergeQueue: verifyImageMagick,
})

export const local = ({ root }: { readonly root: string }) =>
  LocalContainer.makeRunner({ dockerfile: new URL("./Dockerfile", import.meta.url), root })

export default workflow
