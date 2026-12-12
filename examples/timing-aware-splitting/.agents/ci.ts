import * as CI from "@effect-ci/ci"
import { shards, recordTimings } from "./ci/actions.ts"

export default CI.workflow("timing-aware-splitting", function* () {
  yield* CI.all(shards.map((shard) => shard()), { concurrency: "unbounded", discard: true })
  yield* recordTimings()
})
