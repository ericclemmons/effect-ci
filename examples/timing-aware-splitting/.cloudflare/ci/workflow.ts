import * as CI from "@effect-ci/ci"
import { shards, recordTimings } from "./actions.ts"

export default CI.workflow("timing-aware-splitting", function* () {
  for (const shard of shards) yield* shard()
  yield* recordTimings()
})
