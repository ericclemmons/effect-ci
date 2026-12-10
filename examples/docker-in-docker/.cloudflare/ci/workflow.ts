import * as CI from "@effect-ci-testbed/ci"

import * as actions from "./actions.ts"

const workflow = CI.workflow("docker-in-docker", function* () {
  yield* CI.Image(new URL("./Dockerfile", import.meta.url))

  return yield* actions.runImage()
})

export default workflow
