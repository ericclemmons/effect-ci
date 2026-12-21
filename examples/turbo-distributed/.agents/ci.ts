import * as CI from "@effect-ci/ci"
import { makeSnapshotRunner } from "@effect-ci/local-container/snapshots"

export const local = ({ root }: { readonly root: string }) => makeSnapshotRunner({ root, paths: ["app"] })

const checkout = CI.step("checkout", function* () {
  const source = yield* CI.Source
  return (yield* source.checkout()).directory("app")
})

const install = CI.step("install", function* () {
  const workspace = yield* checkout
  return yield* workspace.exec("npm ci")
})

const turboCI = CI.step("Turbo CI", function* () {
  const workspace = yield* install
  const turbo = yield* CI.Toolchain.turbo(workspace)
  return yield* turbo.tags("ci")
})

export default CI.on({
  Push: () => turboCI,
  MergeQueue: () => turboCI,
})
