import * as CI from "@effect-ci/ci"
import { shards, verifyReports } from "./actions.ts"

export default CI.workflow("test-splitting", function* () {
  for (const shard of shards) yield* shard()
  yield* verifyReports()
})
