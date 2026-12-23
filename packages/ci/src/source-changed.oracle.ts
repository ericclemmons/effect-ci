/**
 * This oracle owns the answer of `source.changed(patterns)`: whether a workflow
 * runs the work a pattern list guards, checked on the boolean the call returns
 * or on the workflow failing; the report `source.changes()` returns and the
 * comparison it asks the provider for; and the exported `SourceChanges` and
 * `SourceComparison` schemas. It owns `src/source-changes.ts#makeSourceQueries`,
 * those schemas, and `src/paths.ts#pathPatterns`.
 *
 * ```ts
 * changed("apps/site")                    // → true when apps/site/index.html changed
 * changed("apps/site/")                   // → true when apps/site/index.html changed
 * changed(Glob.escape("docs/[draft].md")) // → true when docs/[draft].md changed
 * changed(["apps/**", "!apps/docs/**"])   // → false when only apps/docs/a.md changed
 * changed("apps/site/**")                 // → true when the comparison is unknown
 * changed("../x")                         // → the workflow fails
 * changes()                                // → { status: "unknown", reason: "plan" } when planning
 * changes()                                // → asks the provider for origin/HEAD's merge-base when local
 * ```
 *
 * Git reports files, never directories. `changed("apps/site")` read as a plain
 * Effect glob names a file that does not exist, so a deploy guarded by it would
 * never run while CI stays green. `apps/site/*` must still stop at its own
 * directory: `apps/site/nested/index.html` does not count.
 *
 * Three parts decide the answer. The comparison is either known (a set of
 * changed repository paths) or unknown. A pattern covers a changed file when
 * it matches the file as an Effect glob, or when it names a directory above
 * the file: a pattern ending in `/` always names directories, and a pattern
 * whose last segment has no unescaped `*`, `?` or `[` may name one. An
 * exclusion is a pattern that starts with `!`.
 *
 * For every unknown comparison (no baseline, planning, a provider that fails,
 * dies or throws, or a provider result that is not a valid `SourceChanges`),
 * `changed` is true: "Unknown comparisons return `true`, so missing evidence
 * runs the work" (SOURCE.md). For every valid pattern list and known set of
 * changed files, `changed` is true exactly when some changed file is covered
 * by a positive pattern, or the list has none, and by no exclusion; order and
 * duplicates do not matter. For every file path, `changed(Glob.escape(path))`
 * is true when that file, or a file under it, changed. For every pattern list
 * that is empty or longer than 64, or holds a pattern that is empty, absolute,
 * has a `.` or `..` segment, a control character, or a `\` that does not escape
 * one of `\ * ? [ ] { }`, the workflow fails rather than answer; a Windows
 * path such as `apps\site\**` is an error, not an escaped `s`; the error says
 * "Provide between 1 and 64 path globs" for a list of the wrong size and
 * "Expected a relative Effect glob" otherwise. For every
 * comparison, `changes()` returns the provider's revisions with its paths
 * sorted and without duplicates, or an unknown result whose reason is `plan`
 * when planning, `no-baseline` when nothing selects a comparison, and
 * `unavailable` otherwise. For every value, `SourceChanges` accepts exactly
 * those valid results and `SourceComparison` exactly `{ base: string, head?:
 * string, mergeBase?: boolean }`. The provider is asked for the explicit
 * comparison, else the event's, else `origin/HEAD`'s merge-base when the
 * source is local and the run is local, else for none; checkout and
 * reference pass through.
 *
 * The model reads only the plan: the pattern strings and the changed paths the
 * provider reports. It uses Effect's `Glob` for single-pattern matching, which
 * `paths.ts` names the owner of matching syntax, and adds the directory and
 * exclusion rules itself; the escaped-name law needs no glob at all. The
 * driver runs a real workflow through `CI.runPromise` with a stub provider and
 * records the boolean, or that the run failed. The check compares that one
 * observation with the model.
 *
 * Limits: Effect's glob engine itself (`*`, `**`, braces, classes) is the
 * reference, not under test. The Git query and its parser are not driven. A
 * root file whose name starts with `!` has an escaped name that reads as an
 * exclusion, so the escaped-name law leaves it out. Which comparison the
 * provider is asked for is not observed. Patterns with `/` inside braces are
 * not generated.
 */
import { differs, oracleProperty, pass, type Observation, type Verdict } from "@tanstack/oracles"
import * as Effect from "effect/Effect"
import * as Glob from "effect/Glob"
import * as Schema from "effect/Schema"
import { isSourceChanges, isSourceComparison } from "./source-changes.ts"
import * as fc from "fast-check"
import type * as CI from "./index.ts"

class FixtureError extends Error {
  readonly _tag = "FixtureError"
}

/** The production module, loaded inside each driver: a module that fails to load is an observation, not a broken file. */
const loadCI = () => import("./index.ts")
const LOAD_FAILED = "the module failed to load"

const DECISION = "Decision by Eric Clemmons (GitHub ericclemmons), 2026-12-05"

// ---------------------------------------------------------------------------
// Plan and observation

/** How the comparison reaches `changed`: the provider's answer, or its absence. */
type Comparison =
  | { readonly kind: "known"; readonly paths: ReadonlyArray<string> }
  | { readonly kind: "no-baseline" | "plan" | "fails" | "dies" | "throws" | "interrupted" | "interrupted later" }
  | { readonly kind: "provider-result"; readonly result: unknown }
  /** No provider answer: the workflow's own Git query decides, given this event and source reference. */
  | { readonly kind: "no-provider"; readonly event: { readonly comparison?: unknown }; readonly reference?: CI.SourceReference }

interface Plan {
  readonly patterns: string | ReadonlyArray<string>
  readonly comparison: Comparison
  /** Which public call the driver makes; `changed` unless stated. */
  readonly query?: "changes" | "source"
  /** Law 8: the explicit comparison, the event, the provider's reference and workspace. */
  readonly explicit?: CI.SourceComparison
  /** `provider` defaults to a local run unless the event names a commit (`sha`). */
  readonly event?: { readonly comparison?: CI.SourceComparison; readonly sha?: string; readonly provider?: "local" | "github" }
  readonly reference?: CI.SourceReference
  readonly workspace?: { readonly root: string }
}

/** The one public fact: the boolean `changed` returned, or a failed workflow and its message. */
type Answer = { readonly kind: "answer"; readonly value: boolean } | { readonly kind: "fails"; readonly message: string }

const BASE = "a".repeat(40), HEAD = "b".repeat(40)

// ---------------------------------------------------------------------------
// Driver: a real workflow, a stub provider, one observation.

const provider = (comparison: Comparison) => {
  switch (comparison.kind) {
    case "known": return () => Effect.succeed({ status: "known", base: BASE, head: HEAD, paths: comparison.paths } as CI.SourceChanges)
    case "fails": return () => Effect.fail(new FixtureError("provider offline"))
    case "dies": return () => Effect.die(new Error("provider defect"))
    case "throws": return () => { throw new Error("provider callback throws") }
    case "interrupted": return () => Effect.interrupt
    case "interrupted later": return () => Effect.andThen(Effect.sleep("5 millis"), Effect.interrupt)
    case "provider-result": return () => Effect.succeed(comparison.result as CI.SourceChanges)
    default: return undefined
  }
}

const driver = async (plan: Plan, observe: (checkpoint: string, value: unknown) => void) => {
  const answer = provider(plan.comparison)
  // The comparison the provider was asked for; null when it was asked for none.
  let asked: unknown = "never asked", checkouts = 0
  const changes = answer && ((comparison?: CI.SourceComparison) => { asked = comparison ?? null; return answer() })
  const ci = await loadCI().catch(() => undefined)
  if (!ci) return observe("answer", { kind: "fails", message: LOAD_FAILED })
  const event = plan.event ?? (plan.comparison.kind === "no-provider" ? plan.comparison.event : undefined)
  const reference = plan.reference ?? (plan.comparison.kind === "no-provider" ? plan.comparison.reference : undefined)
  const workflow = ci.workflow("changed-oracle", function* () {
    const source = yield* ci.Source
    if (plan.query === "source")
      return { reference: source.reference ?? null, workspace: yield* source.checkout(), report: yield* source.changes(plan.explicit) }
    return plan.query === "changes" ? yield* source.changes() : yield* source.changed(plan.patterns)
  })
  try {
    const result = await ci.runPromise(workflow, {
      output: "silent",
      ...(plan.comparison.kind === "plan" ? { mode: "plan" as const } : {}),
      ...(event ? { event: (({ provider, ...fields }: { readonly comparison?: unknown; readonly sha?: string; readonly provider?: "local" | "github" }) =>
        ({ _tag: "Push", raw: { provider: provider ?? (fields.sha ? "github" : "local") }, ...fields }))(event) as never } : {}),
      source: {
        checkout: Effect.suspend(() => { checkouts++; return plan.workspace ? Effect.succeed(plan.workspace as never) : Effect.die("changed() must not check out source") }),
        ...(reference ? { reference } : {}),
        ...(changes ? { changes } : {}),
      },
    })
    if (plan.query === "source") {
      const value = result.value as { reference: unknown; workspace: unknown }
      observe("asked", asked)
      observe("reference", value.reference)
      observe("workspace", value.workspace)
    } else if (plan.query === "changes") observe("changes", { ...result.value as object })
    else observe("answer", { kind: "answer", value: result.value })
  } catch (error) {
    observe("answer", { kind: "fails", message: String((error as Error)?.message ?? error).split("\n")[0] })
  }
  observe("checkouts", checkouts)
}

const answerOf = (trace: ReadonlyArray<Observation>) => trace.find(o => o.checkpoint === "answer")?.value
const check = (law: string) => (_plan: Plan, trace: ReadonlyArray<Observation>, expected: Answer): Verdict =>
  differs("answer", law, answerOf(trace), expected) ?? pass
/** A calibration: the same trace with the opposite answer. */
const flipAnswer = (trace: ReadonlyArray<Observation>) => trace.map(o => o.checkpoint !== "answer" ? o : {
  ...o, value: (o.value as Answer).kind === "answer" ? { kind: "answer", value: !(o.value as { value: boolean }).value } : { kind: "answer", value: true },
})

// ---------------------------------------------------------------------------
// Model: coverage, the directory rule and exclusions. Pure; reads the plan only.

/** True when a segment has a wildcard that is not escaped with `\`. */
const hasWildcard = (segment: string) => {
  for (let i = 0; i < segment.length; i++) {
    if (segment[i] === "\\") i++
    else if ("*?[".includes(segment[i]!)) return true
  }
  return false
}
/** Every directory above a repository path, nearest last: `a/b/c` → `a`, `a/b`. */
const directoriesAbove = (path: string) => {
  const parts = path.split("/")
  return parts.slice(0, -1).map((_, i) => parts.slice(0, i + 1).join("/"))
}
/** Law 2: a pattern covers a file it matches, or a file under a directory it names. */
const covers = (pattern: string, path: string) => {
  const directoryOnly = pattern.endsWith("/")
  const core = directoryOnly ? pattern.slice(0, -1) : pattern
  const glob = Glob.make(core, { dot: true })
  const namesDirectories = directoryOnly || !hasWildcard(core.split("/").at(-1)!)
  return (!directoryOnly && Glob.match(glob, path)) ||
    (namesDirectories && directoriesAbove(path).some(directory => Glob.match(glob, directory)))
}
const listOf = (patterns: string | ReadonlyArray<string>) => typeof patterns === "string" ? [patterns] : patterns
/** Laws 2 and 4: a file counts when a positive pattern (or none exists) covers it and no exclusion does. */
const owedForKnown = (patterns: string | ReadonlyArray<string>, paths: ReadonlyArray<string>): boolean => {
  const list = listOf(patterns)
  const exclusions = list.filter(p => p.startsWith("!")).map(p => p.slice(1))
  const positives = list.filter(p => !p.startsWith("!"))
  return paths.some(path => (positives.length === 0 || positives.some(p => covers(p, path))) &&
    !exclusions.some(p => covers(p, path)))
}

// ---------------------------------------------------------------------------
// Histories: paths from a pool of awkward segment names, patterns built from them.

const SEGMENTS = ["a", "b", "src", "apps", "site", ".github", "index.ts", "README.md", "[draft].md", "{a,b}",
  "x y", "é", "a*b", "q?", "(p)", "#h", "node_modules", "line\nbreak", "!n"] as const
/** Segments a pattern can name literally: a newline cannot appear in a pattern. */
const segment = fc.constantFrom(...SEGMENTS)
const pathSegments = fc.array(segment, { minLength: 1, maxLength: 4 })
const join = (segments: ReadonlyArray<string>) => segments.join("/")
/** A literal pattern segment; a newline becomes `?`, the only way a pattern can reach that file. */
const literal = (segments: ReadonlyArray<string>) =>
  segments.map(s => s.includes("\n") ? s.replaceAll("\n", "?") : Glob.escape(s)).join("/")

const PATTERN_KINDS = ["escaped", "raw", "directory", "wildcard", "inner", "globstar"] as const
interface PatternSpec {
  readonly kind: typeof PATTERN_KINDS[number]
  /** Build from a changed path (by index) rather than from `target`. */
  readonly fromChanged: boolean
  readonly from: number
  readonly target: ReadonlyArray<string>
  /** How many trailing segments a directory, wildcard or globstar pattern drops or replaces. */
  readonly depth: number
  readonly slash: boolean
  readonly negate: boolean
}
interface ListHistory {
  readonly changed: ReadonlyArray<ReadonlyArray<string>>
  readonly patterns: ReadonlyArray<PatternSpec>
}

const patternSpec = (negate: fc.Arbitrary<boolean>) => fc.record({
  kind: fc.constantFrom(...PATTERN_KINDS), fromChanged: fc.boolean(), from: fc.nat({ max: 7 }),
  target: pathSegments, depth: fc.nat({ max: 3 }), slash: fc.boolean(), negate,
})
const listHistory = (negate: fc.Arbitrary<boolean>) => fc.record({
  changed: fc.array(pathSegments, { maxLength: 5 }),
  patterns: fc.array(patternSpec(negate), { minLength: 1, maxLength: 64 }),
})

const patternFrom = (spec: PatternSpec, changed: ReadonlyArray<ReadonlyArray<string>>) => {
  const target = spec.fromChanged && changed.length ? changed[spec.from % changed.length]! : spec.target
  const keep = Math.max(1, target.length - spec.depth)
  const body = (() => {
    switch (spec.kind) {
      case "escaped": return literal(target)
      case "raw": return join(target).replaceAll("\n", "?")
      case "directory": return literal(target.slice(0, keep)) + (spec.slash ? "/" : "")
      case "wildcard": return [...target.slice(0, keep - 1).map(s => literal([s])), "*"].join("/") + (spec.slash ? "/" : "")
      case "inner": {
        // A wildcard before a literal last segment: `apps/*/src`.
        const kept = target.slice(0, keep), at = Math.max(0, kept.length - 2)
        return kept.map((s, i) => i === at ? "*" : literal([s])).join("/") + (spec.slash ? "/" : "")
      }
      case "globstar": return literal(target.slice(0, keep)) + "/**"
    }
  })()
  return (spec.negate ? "!" : "") + body
}
const resolveList = (history: ListHistory): Plan => ({
  patterns: history.patterns.map(spec => patternFrom(spec, history.changed)),
  comparison: { kind: "known", paths: history.changed.map(join) },
})

/** Where the directory rule, rather than a plain glob match, decides a pair. */
const pairStates = (plan: Plan) => {
  const states = new Set<string>()
  const paths = plan.comparison.kind === "known" ? plan.comparison.paths : []
  for (const pattern of listOf(plan.patterns)) for (const path of paths) {
    const core = pattern.replace(/^!/, "").replace(/\/$/, "")
    const glob = Glob.make(core, { dot: true })
    const above = directoriesAbove(path).some(d => Glob.match(glob, d))
    const wildcardLast = hasWildcard(core.split("/").at(-1)!)
    if (pattern.endsWith("/") && above) states.add("trailing slash names a directory")
    else if (!wildcardLast && above && !Glob.match(glob, path)) states.add("bare name names a directory")
    if (wildcardLast && above && !Glob.match(glob, path)) states.add("wildcard stops at its directory")
    if (core.includes("\\") && Glob.match(glob, path)) states.add("escaped name matches")
    if (!wildcardLast && hasWildcard(core) && above && !Glob.match(glob, path)) states.add("inner wildcard names a directory")
  }
  if (listOf(plan.patterns).length === 64) states.add("the largest pattern list")
  return states
}

const spec = (overrides: Partial<PatternSpec>): PatternSpec => ({
  kind: "directory", fromChanged: true, from: 0, target: ["a"], depth: 1, slash: false, negate: false, ...overrides,
})

// ---------------------------------------------------------------------------
// Law 1: unknown runs the work.

/** GitHub caps a comparison's file list at 3,000, so a list that long may be missing changes. */
const CEILING = 3000
/** `count` distinct synthetic paths, `bulk/0` onward. */
function bulk(count: number) { return Array.from({ length: count }, (_, i) => `bulk/${i}`) }

const VALID_LISTS = ["apps/site/**", "absent/**", ["a/**", "!a/**"]] as const
/** The reason SOURCE.md and the SourceChanges type give an unknown comparison. */
type UnknownReason = "unavailable" | "no-baseline" | "plan"
const UNKNOWN: ReadonlyArray<readonly [string, Comparison, UnknownReason]> = [
  ["no baseline", { kind: "no-baseline" }, "no-baseline"],
  ["planning", { kind: "plan" }, "plan"],
  ["provider fails", { kind: "fails" }, "unavailable"],
  ["provider dies", { kind: "dies" }, "unavailable"],
  ["provider throws", { kind: "throws" }, "unavailable"],
  ["unknown: unavailable", { kind: "provider-result", result: { status: "unknown", reason: "unavailable" } }, "unavailable"],
  ["unknown: no-baseline", { kind: "provider-result", result: { status: "unknown", reason: "no-baseline" } }, "no-baseline"],
  ["unknown: unlisted reason", { kind: "provider-result", result: { status: "unknown", reason: "maybe" } }, "unavailable"],
  ["no result", { kind: "provider-result", result: undefined }, "unavailable"],
  ["unlisted status", { kind: "provider-result", result: { status: "partial", paths: [] } }, "unavailable"],
  ["empty base", { kind: "provider-result", result: { status: "known", base: "", head: HEAD, paths: ["x"] } }, "unavailable"],
  ["missing head", { kind: "provider-result", result: { status: "known", base: BASE, paths: ["x"] } }, "unavailable"],
  ["paths not a list", { kind: "provider-result", result: { status: "known", base: BASE, head: HEAD, paths: "x" } }, "unavailable"],
  ["a parent segment", { kind: "provider-result", result: { status: "known", base: BASE, head: HEAD, paths: ["a/../b"] } }, "unavailable"],
  ["a current segment", { kind: "provider-result", result: { status: "known", base: BASE, head: HEAD, paths: ["./a"] } }, "unavailable"],
  ["an absolute path", { kind: "provider-result", result: { status: "known", base: BASE, head: HEAD, paths: ["/etc/x"] } }, "unavailable"],
  ["a NUL", { kind: "provider-result", result: { status: "known", base: BASE, head: HEAD, paths: ["a\0b"] } }, "unavailable"],
  ["an empty path", { kind: "provider-result", result: { status: "known", base: BASE, head: HEAD, paths: [""] } }, "unavailable"],
  ["a non-string path", { kind: "provider-result", result: { status: "known", base: BASE, head: HEAD, paths: [42] } }, "unavailable"],
  ["3,000 paths", { kind: "provider-result", result: { status: "known", base: BASE, head: HEAD, paths: bulk(CEILING) } }, "unavailable"],
  ["a source that is not Git", { kind: "no-provider", event: { comparison: { base: "main" } },
    reference: { kind: "artifact", digest: "sha256:abc", name: "source" } }, "unavailable"],
  ["a comparison the query refuses", { kind: "no-provider", event: { comparison: { base: "main", mergeBase: "yes" } },
    reference: { kind: "local", path: "/repo" } }, "unavailable"],
]
const unknownHistories = UNKNOWN.flatMap(([name, comparison]) =>
  VALID_LISTS.map((patterns, i) => ({ name: `${name} #${i}`, plan: { patterns, comparison } as Plan })))

oracleProperty({
  id: "source-changed/unknown-runs-work",
  law: {
    statement: "For every unknown comparison (no baseline, planning, a provider that fails, dies or throws, a provider result that is not a valid SourceChanges or lists 3,000 or more paths, a source that is not Git with no provider, or a comparison the Git query refuses) and every valid pattern list, changed() is true, and the source is never checked out to learn that.",
    authority: "packages/ci/SOURCE.md § changed: \"Unknown comparisons return `true`, so missing evidence runs the work.\" 3,000 paths is GitHub's cap on a comparison's file list, so a list that long may be missing changes: " + DECISION + ". No checkout for an answer already known to be unknown: " + DECISION + ".",
    limits: "Interruption is not a comparison result; the cancellation law owns it.",
  },
  owns: ["src/source-changes.ts#makeSourceQueries", "src/paths.ts#pathPatterns"],
  histories: { enumerated: unknownHistories, states: ["unknown"] },
  label: history => history.name,
  resolve: history => history.plan,
  model: () => ({ answer: { kind: "answer", value: true } as Answer, checkouts: 0 }),
  reached: () => ["unknown"],
  driver,
  check: (_plan, trace, expected) => {
    const owed = expected as { answer: Answer; checkouts: number }
    return differs("answer", "unknown runs the work", answerOf(trace), owed.answer) ??
      differs("checkouts", "no checkout to learn nothing", trace.find(o => o.checkpoint === "checkouts")?.value, owed.checkouts) ?? pass
  },
  calibrations: [
    { name: "skips on unknown", law: "unknown runs the work", history: { enumerated: 0 }, corrupt: flipAnswer },
    { name: "fetches an artifact it cannot compare", law: "no checkout to learn nothing",
      history: { enumerated: UNKNOWN.findIndex(([name]) => name === "a source that is not Git") * VALID_LISTS.length },
      corrupt: trace => trace.map(o => o.checkpoint === "checkouts" ? { ...o, value: 1 } : o) },
  ],
})

// ---------------------------------------------------------------------------
// Cancellation: stopping the run never turns into running the work.

const CANCELLED = (["interrupted", "interrupted later"] as const).flatMap(kind => (["changed", "changes"] as const).flatMap(query =>
  VALID_LISTS.map((patterns, i) => ({ name: `${kind} / ${query} #${i}`, kind, query, patterns }))))

oracleProperty({
  id: "source-changed/cancellation-stops",
  law: {
    statement: "For every run cancelled while the comparison is being answered (immediately or after a pause), through changed() or changes(), the run stops: it ends interrupted, and the work the comparison guards never runs.",
    authority: `${DECISION}: cancellation (Ctrl-C, a newer push cancelling an older run) stops the run and never becomes an unknown comparison that runs the work. A timeout is a failure, not a cancellation, and stays unknown.`,
    limits: "The provider is cancelled; cancelling the whole run from outside is not generated.",
  },
  owns: ["src/source-changes.ts#makeSourceQueries"],
  histories: { enumerated: CANCELLED, states: ["cancelled"] },
  label: history => history.name,
  model: () => ({ outcome: "interrupted", ran: false }),
  reached: () => ["cancelled"],
  driver: async (history, observe) => {
    let ran = false
    const ci = await loadCI().catch(() => undefined)
    if (!ci) return observe("outcome", LOAD_FAILED)
    const workflow = ci.workflow("cancel-oracle", function* () {
      const source = yield* ci.Source
      const go = history.query === "changed" ? yield* source.changed(history.patterns)
        : (yield* source.changes()).status !== "known" || true
      if (go) ran = true
    })
    try {
      await ci.runPromise(workflow, { output: "silent", source: {
        checkout: Effect.die("cancellation must not check out source"),
        changes: provider({ kind: history.kind })!,
      } })
      observe("outcome", "finished")
    } catch (error) {
      const message = String((error as Error)?.message ?? error)
      observe("outcome", /interrupted/i.test(message) ? "interrupted" : `failed: ${message.split("\n")[0]}`)
    }
    observe("ran", ran)
  },
  check: (_history, trace, expected) => {
    const owed = expected as { outcome: string; ran: boolean }, seen = (c: string) => trace.find(o => o.checkpoint === c)?.value
    return differs("ran", "cancellation stops the run", seen("ran"), owed.ran) ??
      differs("outcome", "cancellation stops the run", seen("outcome"), owed.outcome) ?? pass
  },
  calibrations: [{ name: "runs the work after cancel", law: "cancellation stops the run", history: { enumerated: 0 },
    corrupt: trace => trace.map(o => o.checkpoint === "ran" ? { ...o, value: true } : o.checkpoint === "outcome" ? { ...o, value: "finished" } : o) }],
})

// ---------------------------------------------------------------------------
// Law 2: a pattern covers a file or a directory.

const COVERAGE_STATES = ["bare name names a directory", "trailing slash names a directory",
  "wildcard stops at its directory", "escaped name matches", "inner wildcard names a directory",
  "the largest pattern list"] as const

oracleProperty({
  id: "source-changed/coverage",
  law: {
    statement: "For every valid list of positive patterns and every known set of changed files, changed() is true exactly when some pattern covers some changed file: it matches the file as an Effect glob, or it names a directory above the file (a pattern ending in `/`, or one whose last segment has no unescaped `*`, `?` or `[`).",
    authority: `${DECISION}: match user expectations, so a directory pattern covers the files under it. Glob syntax: packages/ci/src/paths.ts ("Repository-relative Effect globs, including dotfiles"; "Effect owns all matching syntax") and the table in source-changes.test.ts "provider changes use root-relative Effect globs".`,
    limits: "Effect's single-pattern matcher is the reference, not under test. Patterns with `/` inside braces are not generated. A raw segment can start a pattern with `!`; the model then applies the exclusion rule of law 4.",
  },
  owns: ["src/source-changes.ts#makeSourceQueries", "src/paths.ts#pathPatterns"],
  histories: {
    arbitrary: listHistory(fc.constant(false)),
    runs: 60, fixedSeeds: [20261205],
    states: [...COVERAGE_STATES],
    constructed: [
      { name: "bare directory", enters: ["bare name names a directory"],
        build: (): ListHistory => ({ changed: [["apps", "site", "index.ts"]], patterns: [spec({ depth: 1 })] }) },
      { name: "trailing slash", enters: ["trailing slash names a directory"],
        build: (): ListHistory => ({ changed: [["apps", "site", "index.ts"]], patterns: [spec({ depth: 1, slash: true })] }) },
      { name: "wildcard stops", enters: ["wildcard stops at its directory"],
        build: (): ListHistory => ({ changed: [["apps", "site", "src", "index.ts"]], patterns: [spec({ kind: "wildcard", depth: 2 })] }) },
      { name: "inner wildcard", enters: ["bare name names a directory", "inner wildcard names a directory"],
        build: (): ListHistory => ({ changed: [["apps", "site", "src", "index.ts"]], patterns: [spec({ kind: "inner", depth: 1 })] }) },
      { name: "64 patterns", enters: ["the largest pattern list"],
        build: (base): ListHistory => ({ changed: base.changed, patterns: Array.from({ length: 64 }, (_, i) =>
          spec({ kind: "globstar", fromChanged: false, target: [SEGMENTS[i % 18]!, SEGMENTS[(i * 7) % 18]!], depth: 0 })) }) },
      { name: "escaped name", enters: ["escaped name matches"],
        build: (): ListHistory => ({ changed: [["a", "[draft].md"]], patterns: [spec({ kind: "escaped", depth: 0 })] }) },
    ],
  },
  resolve: resolveList,
  model: (plan): Answer => ({ kind: "answer", value: owedForKnown(plan.patterns, (plan.comparison as { paths: ReadonlyArray<string> }).paths) }),
  reached: plan => pairStates(plan),
  driver, check: check("a pattern covers a file or a directory"),
  calibrations: [{ name: "directory pattern skips", law: "a pattern covers a file or a directory",
    history: { constructed: "bare directory" }, corrupt: flipAnswer }],
})

// ---------------------------------------------------------------------------
// Law 3: an escaped name matches exactly that file. Its model needs no glob.

interface EscapedHistory {
  readonly changed: ReadonlyArray<ReadonlyArray<string>>
  readonly target: ReadonlyArray<string>
  readonly includeTarget: boolean
  readonly underTarget: boolean
}
/** Names a pattern can spell: no newline, and no leading `!` (see limits). */
const NAMEABLE: ReadonlyArray<string> = SEGMENTS.filter(s => !s.includes("\n"))
const nameable: fc.Arbitrary<ReadonlyArray<string>> = fc.tuple(fc.constantFrom(...NAMEABLE.filter(s => s !== "!n")),
  fc.array(fc.constantFrom(...NAMEABLE), { maxLength: 3 })).map(([first, rest]): ReadonlyArray<string> => [first, ...rest],
  (value): [string, Array<string>] => {
    if (!Array.isArray(value) || !value.length) throw new Error("not a path")
    return [value[0] as string, value.slice(1) as Array<string>]
  })
const resolveEscaped = (history: EscapedHistory): Plan => {
  const target = join(history.target)
  const extra = history.includeTarget ? [history.underTarget ? `${target}/index.ts` : target] : []
  return { patterns: Glob.escape(target), comparison: { kind: "known", paths: [...history.changed.map(join), ...extra] } }
}

oracleProperty({
  id: "source-changed/escaped-name",
  law: {
    statement: "For every repository file path f whose escaped form is a valid pattern, changed(Glob.escape(f)) is true exactly when f, or a file under f, changed.",
    authority: `${DECISION}: rejecting \`\\\` (and with it Glob.escape) is a bug. effect/src/Glob.ts: "\`\\\` makes the next character literal"; Glob.escape "escapes glob syntax so a string matches only itself".`,
    limits: "A path whose first character is `!` is left out: Glob.escape does not escape `!`, so its escaped form reads as an exclusion. A path with a control character cannot be written as a pattern.",
  },
  owns: ["src/source-changes.ts#makeSourceQueries", "src/paths.ts#pathPatterns"],
  histories: {
    arbitrary: fc.record({ changed: fc.array(pathSegments, { maxLength: 4 }), target: nameable,
      includeTarget: fc.boolean(), underTarget: fc.boolean() }),
    runs: 60, fixedSeeds: [20261205],
    states: ["glob syntax in the name"],
    constructed: [{ name: "bracketed name", enters: ["glob syntax in the name"],
      build: (base): EscapedHistory => ({ ...base, target: ["a", "[draft].md"], includeTarget: true, underTarget: false }) }],
  },
  resolve: resolveEscaped,
  model: (plan): Answer => {
    const target = (plan.patterns as string).replace(/\\(.)/g, "$1")
    const paths = (plan.comparison as { paths: ReadonlyArray<string> }).paths
    return { kind: "answer", value: paths.some(p => p === target || p.startsWith(`${target}/`)) }
  },
  reached: plan => (plan.patterns as string).includes("\\") ? ["glob syntax in the name"] : [],
  driver, check: check("an escaped name matches exactly that file"),
  calibrations: [{ name: "escaped name misses", law: "an escaped name matches exactly that file",
    history: { constructed: "bracketed name" }, corrupt: flipAnswer }],
})

// ---------------------------------------------------------------------------
// Law 4: `!` excludes.

oracleProperty({
  id: "source-changed/exclusion",
  law: {
    statement: "For every valid pattern list and every known set of changed files, a changed file counts when some positive pattern covers it (or the list has no positive pattern) and no `!` pattern covers it; changed() is true exactly when some file counts. List order and duplicates do not matter.",
    authority: `${DECISION}: match user expectations; \`!\` excludes, order-independent, as in .gitignore and GitHub Actions path filters.`,
    limits: "A pattern starting with `!!` is not generated.",
  },
  owns: ["src/source-changes.ts#makeSourceQueries", "src/paths.ts#pathPatterns"],
  histories: {
    arbitrary: listHistory(fc.boolean()),
    runs: 60, fixedSeeds: [20261205],
    states: ["an exclusion removes a covered file", "only exclusions"],
    constructed: [
      { name: "excluded docs", enters: ["an exclusion removes a covered file"],
        build: (): ListHistory => ({ changed: [["apps", "src", "index.ts"]], patterns: [
          spec({ kind: "globstar", depth: 2 }), spec({ kind: "globstar", depth: 1, negate: true })] }) },
      { name: "only exclusions", enters: ["only exclusions"],
        build: (): ListHistory => ({ changed: [["apps", "index.ts"], ["src", "index.ts"]], patterns: [
          spec({ kind: "globstar", depth: 1, negate: true })] }) },
    ],
  },
  resolve: resolveList,
  model: (plan): Answer => ({ kind: "answer", value: owedForKnown(plan.patterns, (plan.comparison as { paths: ReadonlyArray<string> }).paths) }),
  reached: plan => {
    const list = listOf(plan.patterns), paths = (plan.comparison as { paths: ReadonlyArray<string> }).paths
    const exclusions = list.filter(p => p.startsWith("!")).map(p => p.slice(1)), positives = list.filter(p => !p.startsWith("!"))
    const states: string[] = []
    if (paths.some(path => positives.some(p => covers(p, path)) && exclusions.some(p => covers(p, path))))
      states.push("an exclusion removes a covered file")
    if (!positives.length && paths.some(path => !exclusions.some(p => covers(p, path)))) states.push("only exclusions")
    return states
  },
  driver, check: check("an exclusion removes a file"),
  calibrations: [{ name: "exclusion ignored", law: "an exclusion removes a file",
    history: { constructed: "excluded docs" }, corrupt: flipAnswer }],
})

// ---------------------------------------------------------------------------
// Law 5: bad patterns fail loudly.

const INVALID: ReadonlyArray<readonly [string, string | ReadonlyArray<string>]> = [
  ["empty list", []],
  ["65 patterns", Array.from({ length: 65 }, (_, i) => `p${i}/**`)],
  ["empty pattern", ""],
  ["absolute", "/apps/**"],
  ["parent segment", "../apps/**"],
  ["inner parent segment", "apps/../src/**"],
  ["current segment", "./apps/**"],
  ["trailing current segment", "apps/."],
  ["control character", "apps/\tsite"],
  ["newline", "apps/line\nbreak"],
  ["windows path", "apps\\site\\**"],
  ["trailing backslash", "apps\\"],
  ["escaped letter", "a\\b"],
  ["bare exclusion", "!"],
  ["absolute exclusion", "!/apps/**"],
  ["parent exclusion", "!../apps/**"],
  ["one bad pattern among good", ["apps/**", "../x"]],
]

oracleProperty({
  id: "source-changed/bad-patterns-fail",
  law: {
    statement: "For every pattern list that is empty or longer than 64, or that holds a pattern that is empty, absolute, has a `.` or `..` segment, a control character, or a `\\` that does not escape one of `\\ * ? [ ] { }` (after any leading `!`), changed() fails the workflow and never answers: with \"Provide between 1 and 64 path globs\" for a list of the wrong size, and \"Expected a relative Effect glob\" otherwise.",
    authority: "packages/ci/src/paths.ts: \"Provide between 1 and 64 path globs\", \"Expected a relative Effect glob\"; packages/ci/WORKSPACE.md: \"Absolute paths and `..` are rejected.\" Backslash rule and owed messages: " + DECISION + ".",
    limits: "The answer is checked against a known comparison that would otherwise match.",
  },
  owns: ["src/source-changes.ts#makeSourceQueries", "src/paths.ts#pathPatterns"],
  histories: { enumerated: INVALID.map(([name, patterns]) => ({ name, plan: {
    patterns, comparison: { kind: "known", paths: ["apps/site/index.ts", "a/b"] } } as Plan })), states: ["invalid"] },
  label: history => history.name,
  resolve: history => history.plan,
  model: (plan): Answer => {
    const count = listOf(plan.patterns).length
    return { kind: "fails", message: count < 1 || count > 64 ? "Provide between 1 and 64 path globs" : "Expected a relative Effect glob" }
  },
  reached: () => ["invalid"],
  driver, check: check("bad patterns fail loudly"),
  calibrations: [{ name: "bad pattern answers", law: "bad patterns fail loudly", history: { enumerated: 0 }, corrupt: flipAnswer }],
})

// ---------------------------------------------------------------------------
// Law 6: changes() reports the comparison, or why it is unknown.

interface ChangesHistory {
  /** An index into UNKNOWN, or -1 for a provider that reports these changed paths. */
  readonly unknown: number
  readonly changed: ReadonlyArray<ReadonlyArray<string>>
  /** Extra synthetic paths, to reach the 3,000-path ceiling. */
  readonly bulk: 0 | 2999 | 3000
}
const resolveChanges = (history: ChangesHistory): Plan => ({
  patterns: "**", query: "changes",
  comparison: history.unknown < 0 ? { kind: "known", paths: [...history.changed.map(join), ...bulk(history.bulk)] } : UNKNOWN[history.unknown]![1],
})
const REASONS: ReadonlyArray<unknown> = ["unavailable", "no-baseline", "plan"]
/** Law 6: the provider's revisions and its paths as a sorted set, or the reason it is unknown. */
const owedChanges = (comparison: Comparison) => {
  switch (comparison.kind) {
    case "known": return comparison.paths.length >= CEILING ? { status: "unknown", reason: "unavailable" }
      : { status: "known", base: BASE, head: HEAD, paths: [...new Set(comparison.paths)].sort() }
    case "plan": return { status: "unknown", reason: "plan" }
    case "no-baseline": return { status: "unknown", reason: "no-baseline" }
    case "provider-result": {
      const result = comparison.result as { status?: unknown; reason?: unknown } | undefined
      // A provider may itself report a listed unknown reason; every other invalid result is unavailable.
      if (result?.status === "unknown" && REASONS.includes(result.reason)) return { status: "unknown", reason: result.reason }
      return { status: "unknown", reason: "unavailable" }
    }
    default: return { status: "unknown", reason: "unavailable" }
  }
}
const firstWith = (reason: UnknownReason) => UNKNOWN.findIndex(([, , owed]) => owed === reason)

oracleProperty({
  id: "source-changes/report",
  law: {
    statement: "For every comparison, changes() returns { status: \"known\", base, head, paths } with the provider's revisions and its changed paths sorted and without duplicates when it lists fewer than 3,000 paths, or { status: \"unknown\", reason } with reason \"plan\" when planning, \"no-baseline\" when nothing selects a comparison (or the provider says so), and \"unavailable\" otherwise.",
    authority: "packages/ci/SOURCE.md § changes: \"returns either known paths and comparison revisions, or an unknown result with a reason ... Planning returns an unknown comparison.\" Reasons: the SourceChanges type in src/source-changes.ts. Sorted, unique paths: " + DECISION + ".",
    limits: "Which comparison the provider is asked for (explicit, the event's, or the local default) is not observed. The Git query is not driven.",
  },
  owns: ["src/source-changes.ts#makeSourceQueries", "src/paths.ts#pathPatterns"],
  histories: {
    arbitrary: fc.record<ChangesHistory>({ unknown: fc.integer({ min: -1, max: UNKNOWN.length - 1 }), changed: fc.array(pathSegments, { maxLength: 5 }),
      bulk: fc.constantFrom<ChangesHistory["bulk"]>(0, 0, 0, 2999, 3000) }),
    runs: 60, fixedSeeds: [20261205],
    states: ["known", "unordered or repeated paths", "plan", "no-baseline", "unavailable", "just under the ceiling", "at the ceiling"],
    constructed: [
      { name: "repeated paths", enters: ["known", "unordered or repeated paths"],
        build: (): ChangesHistory => ({ unknown: -1, changed: [["src"], ["a"], ["src"]], bulk: 0 }) },
      { name: "just under the ceiling", enters: ["known", "just under the ceiling"],
        build: (): ChangesHistory => ({ unknown: -1, changed: [], bulk: 2999 }) },
      { name: "at the ceiling", enters: ["unavailable", "at the ceiling"],
        build: (): ChangesHistory => ({ unknown: -1, changed: [], bulk: 3000 }) },
      { name: "planning", enters: ["plan"], build: (base): ChangesHistory => ({ ...base, unknown: firstWith("plan") }) },
      { name: "no baseline", enters: ["no-baseline"], build: (base): ChangesHistory => ({ ...base, unknown: firstWith("no-baseline") }) },
      { name: "provider fails", enters: ["unavailable"], build: (base): ChangesHistory => ({ ...base, unknown: firstWith("unavailable") }) },
    ],
  },
  resolve: resolveChanges,
  model: plan => owedChanges(plan.comparison),
  reached: (plan, _trace, expected) => {
    const owed = expected as { status: string; reason?: string }
    const listed = plan.comparison.kind === "known" ? plan.comparison.paths.length : 0
    if (listed >= CEILING) return [owed.reason!, "at the ceiling"]
    if (owed.status !== "known") return [owed.reason!]
    const paths = (plan.comparison as { paths: ReadonlyArray<string> }).paths
    if (listed === CEILING - 1) return ["known", "just under the ceiling"]
    return paths.some((path, i) => i > 0 && path <= paths[i - 1]!) ? ["known", "unordered or repeated paths"] : ["known"]
  },
  driver,
  check: (_plan, trace, expected) =>
    differs("changes", "changes reports the comparison", trace.find(o => o.checkpoint === "changes")?.value ??
      answerOf(trace), expected) ?? pass,
  calibrations: [
    { name: "paths in provider order", law: "changes reports the comparison", history: { constructed: "repeated paths" },
      corrupt: trace => trace.map(o => o.checkpoint !== "changes" ? o :
        { ...o, value: { ...(o.value as object), paths: [...(o.value as { paths: ReadonlyArray<string> }).paths].reverse() } }) },
    { name: "a capped list reported known", law: "changes reports the comparison", history: { constructed: "at the ceiling" },
      corrupt: trace => trace.map(o => o.checkpoint !== "changes" ? o : { ...o, value: { status: "known", base: BASE, head: HEAD, paths: bulk(CEILING).sort() } }) },
    { name: "planning reported unavailable", law: "changes reports the comparison", history: { constructed: "planning" },
      corrupt: trace => trace.map(o => o.checkpoint !== "changes" ? o : { ...o, value: { status: "unknown", reason: "unavailable" } }) },
  ],
})

// ---------------------------------------------------------------------------
// Law 7: the exported schemas accept exactly the valid values.

/** Leaves the grammar picks from; "absent" leaves the key out. */
const TEXT = ["absent", "", "main", 42] as const
const PATH_CHOICES = ["a/b", "é/x y", "line\nbreak", "", "/abs", "a/../b", "./a", "a/.", "a\0b", 7] as const
interface SchemaHistory {
  readonly status: "known" | "unknown" | "partial" | "null"
  readonly base: typeof TEXT[number]
  readonly head: typeof TEXT[number]
  readonly paths: ReadonlyArray<typeof PATH_CHOICES[number]> | "not a list"
  readonly reason: "unavailable" | "no-baseline" | "plan" | "maybe" | "absent"
  readonly mergeBase: "absent" | true | false | "yes"
  /** Extra valid paths appended to a path list, to reach the 3,000-path ceiling. */
  readonly bulk: 0 | 2999 | 3000
}
const set = (key: string, value: unknown) => value === "absent" ? {} : { [key]: value }
const candidates = (h: SchemaHistory) => ({
  changes: h.status === "null" ? null : h.status === "unknown" || h.status === "partial" && h.reason !== "absent"
    ? { status: h.status, ...set("reason", h.reason) }
    : { status: h.status, ...set("base", h.base), ...set("head", h.head), paths: h.paths === "not a list" ? "a/b" : [...h.paths, ...bulk(Math.max(0, h.bulk - h.paths.length))] },
  comparison: { ...set("base", h.base), ...set("head", h.head), ...set("mergeBase", h.mergeBase) },
})
/** Laws 1 and 6's validity, stated without the schema: repository-relative paths, non-empty revisions, listed reasons. */
const validPath = (path: unknown) => typeof path === "string" && path !== "" && !path.startsWith("/") && !path.includes("\0") &&
  path.split("/").every(part => part !== "." && part !== "..")
const validChanges = (value: unknown) => {
  const v = value as Record<string, unknown> | null
  if (v?.status === "unknown") return REASONS.includes(v.reason)
  return v?.status === "known" && typeof v.base === "string" && v.base !== "" && typeof v.head === "string" && v.head !== "" &&
    Array.isArray(v.paths) && v.paths.length < CEILING && v.paths.every(validPath)
}
const validComparison = (value: Record<string, unknown>) => typeof value.base === "string" &&
  (!("head" in value) || typeof value.head === "string") && (!("mergeBase" in value) || typeof value.mergeBase === "boolean")

oracleProperty({
  id: "source-changes/schemas",
  law: {
    statement: "For every value, Schema.is(SourceChanges) is true exactly for a known result with non-empty base and head and a list of fewer than 3,000 repository-relative paths (non-empty, not absolute, no NUL, no `.` or `..` segment), or an unknown result with reason \"unavailable\", \"no-baseline\" or \"plan\"; Schema.is(SourceComparison) is true exactly for { base: string, head?: string, mergeBase?: boolean }; the plain checks isSourceChanges and isSourceComparison say the same.",
    authority: `${DECISION}: SourceComparison and SourceChanges are Effect Schemas that accept exactly the values laws 1 and 6 call valid. Shapes: the SourceComparison and SourceChanges types in src/source-changes.ts and packages/ci/SOURCE.md.`,
    limits: "Keys outside the shape, and a key present with the value undefined, are not generated.",
  },
  owns: ["src/source-schemas.ts#SourceChanges", "src/source-schemas.ts#SourceComparison", "src/source-schemas.ts#RepositoryPath", "src/source-changes.ts#isSourceChanges", "src/source-changes.ts#isSourceComparison"],
  histories: {
    arbitrary: fc.record<SchemaHistory>({
      status: fc.constantFrom("known", "unknown", "partial", "null"),
      base: fc.constantFrom(...TEXT), head: fc.constantFrom(...TEXT),
      paths: fc.oneof(fc.constant("not a list" as const), fc.array(fc.constantFrom(...PATH_CHOICES), { maxLength: 4 })),
      reason: fc.constantFrom("unavailable", "no-baseline", "plan", "maybe", "absent"),
      mergeBase: fc.constantFrom<SchemaHistory["mergeBase"]>("absent", true, false, "yes"),
      bulk: fc.constantFrom<SchemaHistory["bulk"]>(0, 0, 0, 2999, 3000),
    }),
    runs: 100, fixedSeeds: [20261205],
    states: ["valid known", "valid unknown", "invalid changes", "valid comparison", "invalid comparison"],
    constructed: [
      { name: "valid known", enters: ["valid known", "valid comparison"], build: (base): SchemaHistory =>
        ({ ...base, status: "known", base: "main", head: "main", paths: ["a/b", "é/x y", "line\nbreak"], mergeBase: true, bulk: 0 }) },
      { name: "valid unknown", enters: ["valid unknown"], build: (base): SchemaHistory => ({ ...base, status: "unknown", reason: "plan" }) },
      { name: "a parent segment", enters: ["invalid changes"], build: (base): SchemaHistory =>
        ({ ...base, status: "known", base: "main", head: "main", paths: ["a/b", "a/../b"] }) },
      { name: "3,000 paths", enters: ["invalid changes", "valid comparison"], build: (base): SchemaHistory =>
        ({ ...base, status: "known", base: "main", head: "main", paths: ["a/b"], bulk: 3000, mergeBase: "absent" }) },
      { name: "a numeric base", enters: ["invalid comparison"], build: (base): SchemaHistory => ({ ...base, base: 42 }) },
    ],
  },
  model: history => {
    const { changes, comparison } = candidates(history)
    return { changes: validChanges(changes), comparison: validComparison(comparison) }
  },
  reached: (history, _trace, expected) => {
    const owed = expected as { changes: boolean; comparison: boolean }, changes = candidates(history).changes as { status?: string } | null
    return [owed.changes ? (changes?.status === "known" ? "valid known" : "valid unknown") : "invalid changes",
      owed.comparison ? "valid comparison" : "invalid comparison"]
  },
  driver: async (history, observe) => {
    const { changes, comparison } = candidates(history)
    const ci = await import("./source-schemas.ts").catch(() => undefined)
    // A schema that cannot be used is an observed error, judged by the law.
    const accepts = (schema: () => Schema.Top, plain: (value: unknown) => boolean, value: unknown) => {
      try { return !ci ? LOAD_FAILED : Schema.is(schema())(value) === plain(value) ? plain(value) : "the Schema and the plain check disagree" } catch (error) { return `throws: ${String(error)}` }
    }
    observe("changes", accepts(() => ci!.SourceChanges, isSourceChanges, changes))
    observe("comparison", accepts(() => ci!.SourceComparison, isSourceComparison, comparison))
  },
  check: (_history, trace, expected) => {
    const owed = expected as { changes: boolean; comparison: boolean }
    const seen = (checkpoint: string) => trace.find(o => o.checkpoint === checkpoint)?.value
    return differs("changes", "the schemas accept exactly the valid values", seen("changes"), owed.changes) ??
      differs("comparison", "the schemas accept exactly the valid values", seen("comparison"), owed.comparison) ?? pass
  },
  calibrations: [{ name: "a parent segment accepted", law: "the schemas accept exactly the valid values",
    history: { constructed: "a parent segment" },
    corrupt: trace => trace.map(o => o.checkpoint === "changes" ? { ...o, value: true } : o) }],
})

// ---------------------------------------------------------------------------
// Law 8: which comparison the provider is asked for; checkout and reference pass through.

const LOCAL_DEFAULT = { base: "refs/remotes/origin/HEAD", mergeBase: true } as const
const REFERENCES: Record<string, CI.SourceReference | undefined> = {
  none: undefined,
  local: { kind: "local", path: "/repo" },
  git: { kind: "git", repository: "https://example.invalid/repo.git", revision: "c".repeat(40) },
  artifact: { kind: "artifact", digest: "sha256:abc", name: "source" },
}
const selections = ["none", "explicit", "explicit with head"].flatMap(explicit => ["none", "event"].flatMap(event =>
  [false, true].flatMap(revision => [true, false].flatMap(local =>
    Object.keys(REFERENCES).map(reference => ({ explicit, event, revision, local, reference }))))))
const resolveSelection = (h: typeof selections[number]): Plan => ({
  patterns: "**", query: "source", comparison: { kind: "provider-result", result: { status: "unknown", reason: "unavailable" } },
  ...(h.explicit === "none" ? {} : { explicit: h.explicit === "explicit" ? { base: "x" } : { base: "x", head: "y", mergeBase: true } }),
  // No event at all is the default run event: a local Push.
  ...(h.event === "none" && !h.revision && h.local ? {} : { event: {
    ...(h.event === "event" ? { comparison: { base: "e", head: "h" } } : {}), ...(h.revision ? { sha: "r".repeat(40) } : {}),
    provider: h.local ? "local" as const : "github" as const } }),
  ...(REFERENCES[h.reference] ? { reference: REFERENCES[h.reference]! } : {}),
  workspace: { root: `/workspace/${h.reference}` },
})

oracleProperty({
  id: "source-changes/selection",
  law: {
    statement: "For every call of changes(comparison?), the provider is asked for the explicit comparison if one is given, else the event's comparison, else { base: \"refs/remotes/origin/HEAD\", mergeBase: true } when the source is local and the event comes from a local run (raw.provider \"local\"), whatever commit it names, else for none; source.checkout returns the provider's workspace and source.reference is the provider's reference.",
    authority: "packages/ci/SOURCE.md § changed: \"The host's event normally chooses the comparison; an explicit { base, head?, mergeBase? } can override it.\" packages/ci/README.md: \"local runs use the remote default branch\". SOURCE.md § checkout. A local run names its HEAD commit and is still local; any other provider gets no default: the events design (option C) Eric Clemmons approved on 2026-12-15, /Users/eric/.agents/state/effect-ci/artifacts/events-and-workflows.md § 1.",
    limits: "Only a provider with its own changes() is driven; the Git query that runs without one is the Git oracle's.",
  },
  owns: ["src/source-changes.ts#makeSourceQueries"],
  histories: { enumerated: selections, states: ["explicit", "event", "local default", "none"] },
  label: h => `${h.explicit} / ${h.event} / ${h.revision ? "sha" : "no sha"} / ${h.local ? "local run" : "github"} / ${h.reference}`,
  resolve: resolveSelection,
  model: plan => ({
    asked: plan.explicit ?? plan.event?.comparison ??
      (plan.reference?.kind === "local" && (plan.event?.provider ?? (plan.event?.sha ? "github" : "local")) === "local" ? LOCAL_DEFAULT : null),
    reference: plan.reference ?? null,
    workspace: plan.workspace,
  }),
  reached: (plan, _trace, expected) => {
    const asked = (expected as { asked: unknown }).asked
    return [plan.explicit ? "explicit" : plan.event?.comparison ? "event" : asked ? "local default" : "none"]
  },
  driver,
  check: (_plan, trace, expected) => {
    const owed = expected as Record<string, unknown>, seen = (checkpoint: string) => trace.find(o => o.checkpoint === checkpoint)?.value
    const law = "the provider is asked for the selected comparison"
    return differs("asked", law, trace.some(o => o.checkpoint === "asked") ? seen("asked") : answerOf(trace), owed.asked) ?? differs("reference", law, seen("reference"), owed.reference) ??
      differs("workspace", law, seen("workspace"), owed.workspace) ?? pass
  },
  calibrations: [{ name: "event ignored", law: "the provider is asked for the selected comparison", history: { enumerated: "none / event / no sha / local run / none" },
    corrupt: trace => trace.map(o => o.checkpoint === "asked" ? { ...o, value: null } : o) },
  { name: "a local run that names its commit loses the local default", law: "the provider is asked for the selected comparison",
    history: { enumerated: "none / none / sha / local run / local" },
    corrupt: trace => trace.map(o => o.checkpoint === "asked" ? { ...o, value: null } : o) },
  { name: "a GitHub run gets the local default", law: "the provider is asked for the selected comparison",
    history: { enumerated: "none / none / no sha / github / local" },
    corrupt: trace => trace.map(o => o.checkpoint === "asked" ? { ...o, value: LOCAL_DEFAULT } : o) }],
})
