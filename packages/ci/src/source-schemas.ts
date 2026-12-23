// Apart from the rest of the SDK, so a workflow that doesn't use them doesn't load `effect/Schema`.
import * as Schema from "effect/Schema"
import * as Source from "./source-changes.ts"

export const SourceComparison = Schema.declare(Source.isSourceComparison)
export type SourceComparison = Source.SourceComparison

export const SourceChanges = Schema.declare(Source.isSourceChanges)
export type SourceChanges = Source.SourceChanges
