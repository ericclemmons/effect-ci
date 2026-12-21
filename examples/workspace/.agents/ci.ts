import * as CI from "@effect-ci/ci"
import { makeSnapshotRunner } from "@effect-ci/local-container/snapshots"
import * as actions from "./ci/actions.ts"

export const local = ({ root }: { readonly root: string }) =>
  makeSnapshotRunner({ root, paths: ["app"] })

export { compare, inspect, restore } from "./ci/actions.ts"

function* checks() {
  yield* actions.inspect
  yield* actions.compare
  return yield* actions.restore
}

export default CI.on({
  Push: checks,
  MergeQueue: checks,
})
