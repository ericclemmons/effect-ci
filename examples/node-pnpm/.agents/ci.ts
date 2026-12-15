import * as CI from "@effect-ci/ci"

import { commands } from "./ci/actions.ts"

const workflow = CI.workflow("node-pnpm", function* () {
  const { type, ref } = yield* CI.WorkflowEvent

  if (type === "pull_request" || (type === "push" && ref === "refs/heads/main")) {
    return yield* run()
  }

  // A direct `effect-ci run` has no GitHub ref.
  if (type === "workflow_dispatch" && !ref) return yield* run()
})

function* run() {
  const source = yield* CI.Source
  const checkout = yield* CI.step("checkout", source.checkout())
  const workspace = yield* CI.step("install", checkout.exec(commands.install, { cache: false }))
  yield* CI.step("lint", workspace.exec(commands.lint))
  yield* CI.step("test", workspace.exec(commands.test))
  return yield* CI.step("build", workspace.exec(commands.build))
}

export default workflow
export { lint, test, build } from "./ci/actions.ts"
