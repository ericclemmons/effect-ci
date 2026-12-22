import * as CI from "@effect-ci/ci"
import * as Schema from "effect/Schema"

export const checkout = CI.step("checkout", function* () {
  const source = yield* CI.Source
  const workspace = yield* source.checkout()
  return workspace.directory("app")
})

const ShardReport = Schema.Struct({
  index: Schema.Int,
  total: Schema.Int,
  history: Schema.Record(Schema.String, Schema.Finite),
  results: Schema.Array(Schema.Struct({ file: Schema.String, durationMs: Schema.Finite, passed: Schema.Boolean })),
})
type ShardReport = typeof ShardReport.Type

const shellQuote = (value: string) => "'" + value.replaceAll("'", "'\"'\"'") + "'"

// Distinct definitions matter: the runtime memoizes by action ID, not arguments.
export const shards = [0, 1].map((index) => CI.step<ShardReport>(
  `test shard ${index}/2`,
  function* () {
    const workspace = yield* checkout
    const tested = yield* workspace.exec(`node scripts/run-shard.mjs ${index} 2`)
    return yield* tested.readJson(`reports/shard-${index}.json`, ShardReport).pipe(
      CI.whenPlanning(() => ({ index, total: 2, results: [], history: {} })),
    )
  },
))

export const recordTimings = CI.step("record timings", function* () {
  const reports: ShardReport[] = []
  for (const shard of shards) reports.push(yield* shard)
  const workspace = yield* checkout
  // Carry reports as durable action results, then materialize them in the join's
  // own filesystem. This works with isolated Containers as well as local runs.
  // The shell's printf builtin pipes them, so node never gets a large argument.
  const command = `printf '%s' ${shellQuote(JSON.stringify(reports))} | node scripts/update-history.mjs --reports-stdin`
  return yield* workspace.exec(command)
})
