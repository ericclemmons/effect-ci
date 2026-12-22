import * as CI from "@effect-ci/ci"
import { shards, verifyReports } from "./ci/actions.ts"

function* checks() {
  yield* CI.all(shards.map((shard) => shard))
  yield* verifyReports
}

export default CI.on(["Push", "PullRequest", "MergeQueue"], checks)
