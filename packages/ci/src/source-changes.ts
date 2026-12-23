import * as Cause from "effect/Cause"
import * as Effect from "effect/Effect"
import type { CommandExecutor, Event, SourceService } from "./index.ts"
import { planGuesses } from "./internal.ts"
import { pathPatterns, pathsMatch } from "./paths.ts"

/** Explicit committed comparison. Use mergeBase for a PR's branch-point diff. */
export interface SourceComparison {
  readonly base: string
  readonly head?: string
  readonly mergeBase?: boolean
}
export type SourceChanges =
  | { readonly status: "known"; readonly paths: ReadonlyArray<string>; readonly base: string; readonly head: string }
  | { readonly status: "unknown"; readonly reason: "unavailable" | "no-baseline" | "plan" }

// Plain checks, for the same values as the Effect Schemas in source-schemas.ts (source-changed.oracle.ts law 7): `effect/Schema` is a third of what `ci run` would load to start.
const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> => typeof value === "object" && value !== null && !Array.isArray(value)
const isText = (value: unknown): value is string => typeof value === "string" && value !== ""

export const isSourceComparison = (value: unknown): value is SourceComparison => isRecord(value) && typeof value.base === "string" &&
  (!("head" in value) || typeof value.head === "string") && (!("mergeBase" in value) || typeof value.mergeBase === "boolean")

/** Repository-relative: not empty, not absolute, no NUL, and no `.` or `..` segment. */
const isRepositoryPath = (path: unknown): boolean => isText(path) &&
  !path.startsWith("/") && !path.includes("\0") && path.split("/").every(part => part !== "." && part !== "..")

/** GitHub caps a comparison's file list at 3,000, so a list that long may be missing changes. */
export const MAX_PATHS = 2999

export const isSourceChanges = (value: unknown): value is SourceChanges => isRecord(value) && (value.status === "known"
  ? isText(value.base) && isText(value.head) && Array.isArray(value.paths) && value.paths.length <= MAX_PATHS && [...value.paths].every(isRepositoryPath)
  : value.status === "unknown" && (value.reason === "unavailable" || value.reason === "no-baseline" || value.reason === "plan"))

export interface SourceQueries extends SourceService {
  readonly changes: (comparison?: SourceComparison) => Effect.Effect<SourceChanges, unknown>
  /** Unknown comparisons conservatively match. Paths are repository-relative. */
  readonly changed: (patterns: string | ReadonlyArray<string>, comparison?: SourceComparison) => Effect.Effect<boolean, unknown>
}

const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`
const sha = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/
const unavailable = { status: "unknown", reason: "unavailable" } as const
/** A provider's result, with paths as a sorted set; anything that isn't one is unavailable. */
const normalize = (value: unknown): SourceChanges => !isSourceChanges(value) ? unavailable
  : value.status === "known" ? { status: "known", base: value.base, head: value.head, paths: [...new Set(value.paths)].sort() }
  : { status: "unknown", reason: value.reason }

/** Fixed, read-only Git query shared by local and native source providers. */
export function gitSourceChangesCommand(selected: SourceComparison, revision = "HEAD"): string | undefined {
  if (!isSourceComparison(selected)) return undefined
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
  readonly event: Event
  readonly mode: "plan" | "execute"
}): SourceQueries {
  // One comparison per run, however many actions ask for it.
  const memo = new Map<string, SourceChanges>()
  const changes = (comparison?: SourceComparison): Effect.Effect<SourceChanges, unknown> => {
    const key = JSON.stringify(comparison ?? null)
    const hit = memo.get(key)
    if (hit) return Effect.succeed(hit)
    const query = Effect.gen(function* () {
      // Arbitrary if/else cannot describe both branches. Planning does not fetch
      // source or inspect the developer's filesystem to choose one silently.
      if (options.mode === "plan") { planGuesses.count++; return { status: "unknown", reason: "plan" } as const }
      const selected = comparison ?? options.event.comparison ??
        (source.reference?.kind === "local" && options.event.raw.provider === "local"
          ? { base: "refs/remotes/origin/HEAD", mergeBase: true } : undefined)
      if (source.changes) return normalize(yield* source.changes(selected))
      if (!selected) return { status: "unknown", reason: "no-baseline" } as const
      if (source.reference && source.reference.kind !== "git" && source.reference.kind !== "local") return unavailable
      const command = gitSourceChangesCommand(selected, options.event.sha)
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
