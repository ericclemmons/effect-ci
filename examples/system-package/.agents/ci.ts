import * as CI from "@effect-ci/ci"
import * as LocalContainer from "@effect-ci/local-container"

import * as actions from "./ci/actions.ts"

const workflow = CI.workflow("system-package", function* () {
  return yield* actions.verifyImageMagick()
})

export const local = ({ root }: { readonly root: string }) =>
  LocalContainer.makeRunner({ image: "node:24-bookworm-slim", root })

export default workflow
