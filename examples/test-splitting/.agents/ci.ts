import * as CI from "@effect-ci/ci"
import { shards, verifyReports } from "./ci/actions.ts"

export default CI.workflow("test-splitting", function* () {
  yield* CI.all(shards.map((shard) => shard()), { concurrency: "unbounded", discard: true })
  yield* verifyReports()
})
