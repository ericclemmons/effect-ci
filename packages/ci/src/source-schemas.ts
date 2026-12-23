// Apart from the rest of the SDK, so a workflow that doesn't use them doesn't load `effect/Schema`.
import * as Schema from "effect/Schema"
import { MAX_PATHS } from "./source-changes.ts"

/** Explicit committed comparison. Use mergeBase for a PR's branch-point diff. */
export const SourceComparison = Schema.Struct({
  base: Schema.String,
  head: Schema.optionalKey(Schema.String),
  mergeBase: Schema.optionalKey(Schema.Boolean),
})
export type SourceComparison = typeof SourceComparison.Type

/** Repository-relative: not empty, not absolute, no NUL, and no `.` or `..` segment. */
const RepositoryPath = Schema.NonEmptyString.check(Schema.makeFilter(path =>
  !path.startsWith("/") && !path.includes("\0") && path.split("/").every(part => part !== "." && part !== "..")))

export const SourceChanges = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("known"),
    paths: Schema.Array(RepositoryPath).check(Schema.isMaxLength(MAX_PATHS)),
    base: Schema.NonEmptyString,
    head: Schema.NonEmptyString,
  }),
  Schema.Struct({ status: Schema.Literal("unknown"), reason: Schema.Literals(["unavailable", "no-baseline", "plan"]) }),
])
export type SourceChanges = typeof SourceChanges.Type
