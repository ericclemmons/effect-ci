import * as CI from "@effect-ci-testbed/ci"

import * as actions from "./actions.ts"

const workflow = CI.workflow("docker-in-docker", function* () {
  yield* CI.Image("./.cloudflare/ci/Dockerfile")

  return yield* actions.runImage()
})

export default workflow
