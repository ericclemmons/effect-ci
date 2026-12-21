import * as CI from "@effect-ci/ci"
import * as actions from "./actions.ts"

export default CI.on({
  Push: function* () {
    const source = yield* CI.Source
    const changed = yield* source.changed([
      "examples/conditional-deploy/**",
      "packages/ci/**",
      "pnpm-lock.yaml",
    ])

    // When nothing changed, the run has no deploy and no checkout.
    if (changed) {
      yield* actions.deploy
    }
  },
})
