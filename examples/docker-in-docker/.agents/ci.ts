import * as CI from "@effect-ci/ci"

import * as actions from "./ci/actions.ts"

const workflow = CI.workflow("docker-in-docker", function* () {
  yield* CI.image(new URL("./ci/Dockerfile", import.meta.url))

  return yield* actions.runImage()
})

export default workflow
