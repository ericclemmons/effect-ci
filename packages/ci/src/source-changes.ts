import * as Cause from "effect/Cause"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import type { CommandExecutor, SourceService, WorkflowEventShape } from "./index.ts"
import { pathPatterns, pathsMatch } from "./paths.ts"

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

/** GitHub caps a comparison's file list at 3,000, so a list that long may be missing changes. */
const MAX_PATHS = 2999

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

export interface SourceQueries extends SourceService {
  readonly changes: (comparison?: SourceComparison) => Effect.Effect<SourceChanges, unknown>
  /** Unknown comparisons conservatively match. Paths are repository-relative. */
  readonly changed: (patterns: string | ReadonlyArray<string>, comparison?: SourceComparison) => Effect.Effect<boolean, unknown>
}

const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`
const sha = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/
const unavailable = { status: "unknown", reason: "unavailable" } as const
const decodeChanges = Schema.decodeUnknownOption(SourceChanges)
/** A provider's result as the SourceChanges schema reads it, with paths as a sorted set; anything else is unavailable. */
const normalize = (value: unknown): SourceChanges => Option.match(decodeChanges(value), {
  onNone: () => unavailable,
  onSome: changes => changes.status === "known" ? { ...changes, paths: [...new Set(changes.paths)].sort() } : changes,
})

/** Fixed, read-only Git query shared by local and native source providers. */
export function gitSourceChangesCommand(selected: SourceComparison, revision = "HEAD"): string | undefined {
  if (!Schema.is(SourceComparison)(selected)) return undefined
  const target = selected.head ?? revision
  if (!selected.base || typeof target !== "string" || !target || /[\x00-\x1f]/.test(selected.base + target)) return undefined
  return [
    // Avoid index refresh writes while inspecting committed source.
    'dirty=$(git --no-optional-locks -c core.fsmonitor=false status --porcelain --untracked-files=normal)',
    'test -z "$dirty"',
    `base=$(git rev-parse --verify --end-of-options ${quote(selected.base + "^{commit}")})`,
    `head=$(git rev-parse --verify --end-of-options ${quote(target + "^{commit}")})`,
    'current=$(git rev-parse --verify HEAD)',
    'test "$current" = "$head"',
    ...(selected.mergeBase ? ['base=$(git merge-base "$base" "$head")'] : []),
    "printf '%s\\0%s\\0' \"$base\" \"$head\"",
    'git --no-pager diff --no-ext-diff --no-textconv --no-relative --no-renames --name-only -z "$base" "$head" --',
  ].join(" && ")
}

export function parseGitSourceChanges(result: { readonly stdout: string; readonly exitCode: number }): SourceChanges {
  if (result.exitCode !== 0) return unavailable
  const [base, head, ...paths] = result.stdout.split("\0")
  if (!sha.test(base ?? "") || !sha.test(head ?? "") || paths.pop() !== "") return unavailable
  return normalize({ status: "known", base, head, paths })
}

export function makeSourceQueries(source: SourceService, options: {
  readonly executor: CommandExecutor
  readonly workflowId: string
  readonly event: WorkflowEventShape
  readonly mode: "plan" | "execute"
}): SourceQueries {
  // One comparison per run: plan discovery and execution share its answer.
  const memo = new Map<string, SourceChanges>()
  const changes = (comparison?: SourceComparison): Effect.Effect<SourceChanges, unknown> => {
    const key = JSON.stringify(comparison ?? null)
    const hit = memo.get(key)
    if (hit) return Effect.succeed(hit)
    const query = Effect.gen(function* () {
      // Arbitrary if/else cannot describe both branches. Planning does not fetch
      // source or inspect the developer's filesystem to choose one silently.
      if (options.mode === "plan") return { status: "unknown", reason: "plan" } as const
      const selected = comparison ?? options.event.comparison ??
        (source.reference?.kind === "local" && !options.event.revision
          ? { base: "refs/remotes/origin/HEAD", mergeBase: true } : undefined)
      if (source.changes) return normalize(yield* source.changes(selected))
      if (!selected) return { status: "unknown", reason: "no-baseline" } as const
      if (source.reference && source.reference.kind !== "git" && source.reference.kind !== "local") return unavailable
      const command = gitSourceChangesCommand(selected, options.event.revision)
      if (!command) return unavailable
      const workspace = yield* source.checkout
      const result = yield* options.executor.execute({ workspace, command, workflowId: options.workflowId,
        stepId: "$source-changes", options: {}, onOutput: () => {} })
      return parseGitSourceChanges(result)
    })
    return query.pipe(Effect.timeout("30 seconds"), Effect.catchCauseIf(cause => Cause.hasFails(cause) || Cause.hasDies(cause),
      () => Effect.succeed({ status: "unknown", reason: "unavailable" } as const)),
      Effect.tap(result => Effect.sync(() => { memo.set(key, result) })))
  }
  return {
    checkout: source.checkout,
    ...(source.reference ? { reference: source.reference } : {}),
    changes,
    changed: (patterns, comparison) => Effect.suspend(() => {
      const matches = pathsMatch(pathPatterns(patterns))
      return changes(comparison).pipe(Effect.map(result => result.status === "unknown" || matches(result.paths)))
    }),
  }
}
