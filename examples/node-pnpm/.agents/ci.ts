import * as CI from "@effect-ci/ci"

import { commands } from "./ci/actions.ts"

export default CI.on({
  Push: run,
  PullRequest: run,
  MergeQueue: run,
})

function* run() {
  const source = yield* CI.Source
  const checkout = yield* CI.step("checkout", source.checkout())
  const workspace = yield* CI.step("install", checkout.exec(commands.install))
  yield* CI.step("lint", workspace.exec(commands.lint))
  yield* CI.step("test", workspace.exec(commands.test))
  return yield* CI.step("build", workspace.exec(commands.build))
}

export { lint, test, build } from "./ci/actions.ts"
