import * as CI from "@effect-ci/ci"

import * as actions from "./ci/actions.ts"

function* runImage() {
  yield* CI.image(new URL("./ci/Dockerfile", import.meta.url))

  return yield* actions.runImage
}

const workflow = CI.on({
  Push: runImage,
  MergeQueue: runImage,
})

export default workflow
