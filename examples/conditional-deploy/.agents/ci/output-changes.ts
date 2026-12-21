import * as CI from "@effect-ci/ci"
import { directoryDeployment } from "@effect-ci/ci/directory-deployment"
import { fileURLToPath } from "node:url"

// Host configuration: one local destination and its complete deployable scope.
// A remote host supplies its own provider; the workflow needs no target hashes.
const destination = directoryDeployment({
  directory: fileURLToPath(new URL("../../.effect-ci/deployments/site", import.meta.url)),
  paths: ["dist/**"],
})

const checkout = CI.step("checkout", function* () {
  const source = yield* CI.Source
  return yield* source.checkout()
})
const build = CI.step("build", function* () {
  const workspace = (yield* checkout).directory("outputs")
  return yield* workspace.exec("node build.mjs")
})
const deploy = CI.step("deploy", function* () {
  const workspace = yield* build
  yield* destination.publish(workspace); return workspace
})

export const local: CI.RunConfiguration = { workspaceChanges: destination.changes }

export default CI.on({
  Push: function* () {
    const workspace = yield* build
    if (yield* workspace.changed("dist/**")) return yield* deploy
    return workspace
  },
  MergeQueue: () => build,
})
