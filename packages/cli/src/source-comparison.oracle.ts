/**
 * This oracle owns how the CLI turns a GitHub event into a source comparison:
 * `githubSourceComparison(type, payload, revision)` in src/source-comparison.ts,
 * checked on what `source.changes()` then reports in a real Git checkout.
 *
 * ```ts
 * // A PR branch while main keeps moving; Actions checks out GitHub's merge commit:
 * changes()  // → the PR's own files (plus main's, if the event's base SHA is older), never fewer
 * // The same PR checked out at its head:
 * changes()  // → exactly the PR's own files, not main's
 * // merge_commit_sha is null, or GITHUB_SHA is a commit the event does not name:
 * changes()  // → unknown, so the work runs
 * ```
 *
 * GitHub describes a change in the event payload: a push's `before` and
 * `after`, a pull request's base and head SHAs and its test merge commit, a
 * merge queue's base and head. Actions checks out one commit (`GITHUB_SHA`).
 * A comparison is only trustworthy when the payload names that commit.
 *
 * For every repository history (commits on main, a PR branch, main moving on,
 * GitHub's merge commit), every event (push, pull_request at the head or at
 * the merge commit, merge_group) and every payload (consistent, a stale base
 * SHA, a field zeroed, missing, uppercase or short, a checkout the payload does
 * not name), `changes()` on the checked-out commit is: for a push, exactly the
 * files that differ between `before` and `after`; for a pull request checked
 * out at its head, exactly the files that differ between the head and its
 * merge base with the payload's base SHA (the PR's own files, since GitHub's
 * base is main); for a
 * pull request checked out at its merge commit, exactly the files that differ
 * between the event's base SHA and the merge commit, which include every file
 * the PR changed; for a merge group, exactly the files that differ between its
 * base and head; and unknown (`no-baseline`) whenever a needed field is not a
 * full lowercase non-zero SHA or the checkout is not the commit the payload
 * names.
 *
 * The model replays the history on in-memory trees and never runs Git. The
 * driver builds the same history in a temporary repository with real Git
 * (including GitHub's no-fast-forward merge commit), writes the payload GitHub
 * would send, checks out `GITHUB_SHA`, and runs `source.changes()` through a
 * real workflow with the comparison `githubSourceComparison` chose.
 *
 * Limits: main and the PR edit different files, so the merge never conflicts.
 * Event types other than push, pull_request and merge_group are not generated
 * (they select no comparison). Renames and modes are the Git oracle's.
 */
import { differs, oracleProperty, pass, type Observation } from "@tanstack/oracles"
import * as Effect from "effect/Effect"
import * as fc from "fast-check"
import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync, unlinkSync, writeFileSync, mkdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import type * as Comparison from "./source-comparison.ts"

const loadComparison = (): Promise<typeof Comparison> => import("./source-comparison.ts")
const loadCI = () => import("@effect-ci/ci")
const LAW = "the event's comparison"

// ---------------------------------------------------------------------------
// History.

interface Edit { readonly file: 0 | 1 | 2; readonly value: 0 | 1 | 2 | 3 | null }
type Commit = ReadonlyArray<Edit>
type Field = "base" | "head" | "merge"
type Corruption = "none" | "zeros" | "missing" | "uppercase" | "short" | "null event object"
interface GitHubHistory {
  readonly mainBefore: ReadonlyArray<Commit>
  readonly pr: ReadonlyArray<Commit>
  readonly mainAfter: ReadonlyArray<Commit>
  readonly event: "push" | "pull_request" | "merge_group" | "workflow_dispatch"
  /** pull_request only: which commit Actions checks out. */
  readonly checkout: "head" | "merge"
  /** The payload's base: main's tip (consistent) or where the branch left (stale); for a push, `before`. */
  readonly base: "tip" | "branch point" | "root"
  /** GITHUB_SHA is the commit the payload names, another one, or unset (a local run replaying a payload),
   * with the checkout at the named commit or elsewhere. */
  readonly revision: "named" | "other" | "absent" | "absent, elsewhere"
  /** The payload also carries the other event types' fields, each naming the checkout. */
  readonly extra: boolean
  /** One payload field, corrupted. */
  readonly corrupt: Field
  readonly corruption: Corruption
}

const edit = fc.record<Edit>({ file: fc.constantFrom<Edit["file"]>(0, 1, 2), value: fc.constantFrom<Edit["value"]>(0, 1, 2, 3, null) })
const commits = (min: number, max: number) => fc.array(fc.array(edit, { minLength: 1, maxLength: 3 }), { minLength: min, maxLength: max })
const often = <A>(own: A, ...others: ReadonlyArray<A>) =>
  fc.oneof({ weight: 4 * others.length, arbitrary: fc.constant(own) }, ...others.map(o => ({ weight: 1, arbitrary: fc.constant(o) })))
const githubHistory: fc.Arbitrary<GitHubHistory> = fc.record<GitHubHistory>({
  mainBefore: commits(0, 2), pr: commits(1, 3), mainAfter: commits(0, 2),
  event: fc.constantFrom<GitHubHistory["event"]>("push", "pull_request", "pull_request", "merge_group", "workflow_dispatch"),
  checkout: fc.constantFrom<GitHubHistory["checkout"]>("head", "merge"),
  base: fc.constantFrom<GitHubHistory["base"]>("tip", "tip", "branch point", "root"),
  revision: often<GitHubHistory["revision"]>("named", "other", "absent", "absent, elsewhere"),
  extra: fc.constantFrom(false, false, false, true),
  corrupt: fc.constantFrom<Field>("base", "head", "merge"),
  corruption: often<Corruption>("none", "zeros", "missing", "uppercase", "short", "null event object"),
})

// ---------------------------------------------------------------------------
// Model: trees, and the comparison GitHub's payload supports.

type Tree = ReadonlyMap<string, string>
const apply = (tree: Tree, commit: Commit, prefix: string): Tree => {
  const next = new Map(tree)
  for (const e of commit) e.value === null ? next.delete(`${prefix}/${e.file}.txt`) : next.set(`${prefix}/${e.file}.txt`, `${prefix}${e.value}\n`)
  return next
}
const diff = (a: Tree, b: Tree) => [...new Set([...a.keys(), ...b.keys()])].filter(p => a.get(p) !== b.get(p)).sort()
/** Every tree the history needs, by name. */
const treesOf = (h: GitHubHistory) => {
  const root: Tree = new Map([["README.md", "fixture\n"]])
  const branchPoint = h.mainBefore.reduce((t, c) => apply(t, c, "m"), root)
  const head = h.pr.reduce((t, c) => apply(t, c, "p"), branchPoint)
  const tip = h.mainAfter.reduce((t, c) => apply(t, c, "m"), branchPoint)
  // Disjoint files: the merge is main's tip plus the PR's own changes.
  const merge = new Map(tip)
  for (const p of diff(branchPoint, head)) head.has(p) ? merge.set(p, head.get(p)!) : merge.delete(p)
  return { root, branchPoint, head, tip, merge: merge as Tree }
}
/** Which payload fields this event needs, given the checkout. */
const needed = (h: GitHubHistory): ReadonlyArray<Field> =>
  h.event === "pull_request" ? (h.checkout === "merge" ? ["base", "head", "merge"] : ["base", "head"]) : ["base", "head"]

type Owed = { readonly status: "known"; readonly paths: ReadonlyArray<string> } | { readonly status: "unknown"; readonly reason: string }
/** `elsewhere` is a side commit no payload names. */
type Name = "root" | "branch point" | "head" | "tip" | "merge" | "elsewhere"
/** Commits by identity: the branch point is the root when main had no commits first; the tip is the branch point when main stood still. */
const id = (h: GitHubHistory, n: Name) => n === "head" || n === "merge" || n === "elsewhere" ? n
  : `m${n === "root" ? 0 : n === "branch point" ? h.mainBefore.length : h.mainBefore.length + h.mainAfter.length}`
/** The commit the payload names for this checkout. */
const named = (h: GitHubHistory): Name =>
  h.event === "push" || h.event === "workflow_dispatch" ? "tip" : h.event === "merge_group" || h.checkout === "merge" ? "merge" : "head"
/** Where Actions (or the developer) checked out. */
const checkedOut = (h: GitHubHistory): Name =>
  h.revision === "named" || h.revision === "absent" ? named(h) : "elsewhere"
const owed = (h: GitHubHistory): Owed => {
  const t = treesOf(h)
  const absent = h.revision === "absent" || h.revision === "absent, elsewhere"
  // Without GITHUB_SHA a pull request compares its head; a merge-commit field is not needed.
  const fields: ReadonlyArray<Field> = absent && h.event === "pull_request" ? ["base", "head"] : needed(h)
  const usable = h.event !== "workflow_dispatch" && !(h.corruption === "null event object" ||
    (h.corruption !== "none" && fields.includes(h.corrupt))) && h.revision !== "other"
  // No comparison: an event run has nothing to compare; a local run falls back to origin/HEAD, which this repository lacks.
  if (!usable) return { status: "unknown", reason: absent ? "unavailable" : "no-baseline" }
  const head: Name = absent && h.event === "pull_request" ? "head" : named(h)
  if (id(h, checkedOut(h)) !== id(h, head)) return { status: "unknown", reason: "unavailable" }
  const base = h.base === "root" ? t.root : h.base === "branch point" ? t.branchPoint : t.tip
  switch (h.event) {
    case "push": return { status: "known", paths: diff(base, t.tip) }
    case "merge_group": return { status: "known", paths: diff(base, t.merge) }
    // At the head: from the merge base of the payload's base and the head (where the PR left main, unless the base is older).
    default: return { status: "known", paths: head === "head" ? diff(h.base === "root" ? t.root : t.branchPoint, t.head) : diff(base, t.merge) }
  }
}

const states = (h: GitHubHistory, e: Owed) => {
  const s: string[] = [e.status === "known" ? `${h.event}${h.event === "pull_request" ? ` at ${h.checkout}` : ""}` : "unknown"]
  const t = treesOf(h)
  if (e.status === "known" && h.mainAfter.length && diff(t.branchPoint, t.tip).length) s.push("main moved on")
  if (e.status === "known" && h.event === "pull_request" && h.checkout === "merge" && h.base !== "tip") s.push("stale base SHA")
  if (e.status === "known" && e.paths.length === 0) s.push("nothing changed")
  return s
}

// ---------------------------------------------------------------------------
// Driver: real Git, GitHub's payload, the comparison, source.changes().

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8",
  env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "o", GIT_AUTHOR_EMAIL: "o@example.invalid",
    GIT_COMMITTER_NAME: "o", GIT_COMMITTER_EMAIL: "o@example.invalid", GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z" } }).trim()
const commit = (dir: string, c: Commit, prefix: string) => {
  for (const e of c) {
    const file = join(dir, prefix, `${e.file}.txt`)
    if (e.value === null) { try { unlinkSync(file) } catch { /* already absent */ } }
    else { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, `${prefix}${e.value}\n`) }
  }
  git(dir, "add", "-A"); git(dir, "commit", "-q", "--allow-empty", "-m", prefix)
}
const spoil = (sha: string, c: Corruption): unknown =>
  c === "zeros" ? "0".repeat(40) : c === "uppercase" ? sha.toUpperCase() : c === "short" ? sha.slice(0, 12) : c === "missing" ? undefined : sha

const driver = async (h: GitHubHistory, observe: (checkpoint: string, value: unknown) => void) => {
  const dir = mkdtempSync(join(tmpdir(), "oracle-github-"))
  try {
    git(dir, "init", "-q", "-b", "main")
    writeFileSync(join(dir, "README.md"), "fixture\n"); git(dir, "add", "-A"); git(dir, "commit", "-q", "-m", "root")
    const root = git(dir, "rev-parse", "HEAD")
    for (const c of h.mainBefore) commit(dir, c, "m")
    const branchPoint = git(dir, "rev-parse", "HEAD")
    git(dir, "checkout", "-q", "-b", "feature")
    for (const c of h.pr) commit(dir, c, "p")
    const head = git(dir, "rev-parse", "HEAD")
    git(dir, "checkout", "-q", "main")
    for (const c of h.mainAfter) commit(dir, c, "m")
    const tip = git(dir, "rev-parse", "HEAD")
    // GitHub's test merge commit (and a merge queue's head): main's tip merged with the PR, never fast-forwarded.
    git(dir, "checkout", "-q", "--detach", tip); git(dir, "merge", "-q", "--no-ff", "--no-edit", "feature")
    const merge = git(dir, "rev-parse", "HEAD")
    git(dir, "checkout", "-q", "--detach", root); git(dir, "commit", "-q", "--allow-empty", "-m", "elsewhere")
    const elsewhere = git(dir, "rev-parse", "HEAD")

    const base = h.base === "root" ? root : h.base === "branch point" ? branchPoint : tip
    const field = (f: Field, sha: string) => h.corruption !== "none" && h.corrupt === f ? spoil(sha, h.corruption) : sha
    const nulled = h.corruption === "null event object"
    const shapes = {
      push: { before: field("base", base), after: field("head", tip) },
      merge_group: { merge_group: nulled ? null : { base_sha: field("base", base), head_sha: field("head", merge) } },
      pull_request: { pull_request: nulled ? null : { base: { sha: field("base", base) }, head: { sha: field("head", head) }, merge_commit_sha: field("merge", merge) } },
    }
    // Other event types' fields, consistent with the checkout: only the event's own type may be read.
    const others = { before: base, after: tip, merge_group: { base_sha: base, head_sha: merge },
      pull_request: { base: { sha: base }, head: { sha: head }, merge_commit_sha: merge } }
    const own = h.event === "workflow_dispatch" ? shapes.push : shapes[h.event]
    const payload = h.event === "push" && nulled ? null : h.extra ? { ...others, ...own } : own
    const sha = { root, "branch point": branchPoint, head, tip, merge, elsewhere } as const
    const target = sha[checkedOut(h)]
    const revision = h.revision === "absent" || h.revision === "absent, elsewhere" ? undefined : target
    git(dir, "checkout", "-q", "--detach", target)

    const [module, ci] = await Promise.all([loadComparison(), loadCI()]).catch(() => [undefined, undefined])
    if (!module || !ci) return observe("changes", "the module failed to load")
    let comparison: unknown
    try { comparison = module.githubSourceComparison(h.event, JSON.parse(JSON.stringify(payload)), revision) }
    catch (error) { return observe("changes", `throws: ${String(error)}`) }
    const workflow = ci.workflow("github-oracle", function* () { return yield* (yield* ci.Source).changes() })
    try {
      const result = await ci.runPromise(workflow, { output: "silent",
        // Without a revision, the CLI runs as a local checkout: source.changes() falls back to origin/HEAD.
        event: { ...(h.event === "merge_group" ? { _tag: "Other", name: h.event } : { _tag: ({ push: "Push", pull_request: "PullRequest", workflow_dispatch: "Dispatch" } as const)[h.event] }),
          raw: { provider: revision ? "github" : "local", name: h.event }, ...(revision ? { sha: revision } : {}), ...(comparison ? { comparison: comparison as never } : {}) } as never,
        source: { checkout: Effect.sync(() => ci.Workspace.local(dir)), reference: { kind: "local", path: dir } } })
      const value = result.value as { status: string; paths?: ReadonlyArray<string>; reason?: string; head?: string }
      observe("changes", value.status === "known" ? { status: "known", paths: value.paths } : { status: "unknown", reason: value.reason })
      // The reported head is the commit Actions checked out.
      observe("head is the checkout", value.status !== "known" || value.head === target)
    } catch (error) { observe("changes", `throws: ${String(error)}`) }
  } finally { rmSync(dir, { recursive: true, force: true }) }
}

const PR: Commit[] = [[{ file: 0, value: 1 }], [{ file: 1, value: 2 }]]
const MAIN: Commit[] = [[{ file: 2, value: 3 }]]
const H = (o: Partial<GitHubHistory>): GitHubHistory => ({ mainBefore: [[{ file: 0, value: 0 }]], pr: PR, mainAfter: MAIN,
  event: "pull_request", checkout: "merge", base: "tip", revision: "named", extra: false, corrupt: "merge", corruption: "none", ...o })

oracleProperty({
  id: "github-comparison/event",
  law: {
    statement: "For every repository history, GitHub event and payload, changes() on the checked-out commit is: for a push, exactly the files differing between before and after; for a pull request at its head, exactly the files that differ between the head and its merge base with the payload's base SHA (the PR's own files, since GitHub's base is main); for a pull request at GitHub's merge commit, exactly the files differing between the payload's base SHA and the merge commit (so every file the PR changed); for a merge group, exactly the files differing between its base and head; and unknown whenever the event type is not one of these, the event object is null, a needed field of the event's own type is not a full lowercase non-zero SHA (other types' fields are ignored), or GITHUB_SHA is set and is not the commit the payload names. With GITHUB_SHA unset (a local replay), a pull request compares its head, and the report is known only when the checkout is the commit the comparison names. A known report's head is the checked-out commit.",
    authority: "src/source-comparison.ts: \"Normalize GitHub's actual event comparison, never a changed-files summary. Missing/mismatched metadata leaves changes unknown so the source runs work.\" source-comparison.test.ts (push, pull_request at head and at merge_commit_sha, merge_group; zero, mismatched and missing metadata). packages/ci/SOURCE.md § changed: \"The host's event normally chooses the comparison.\"",
    limits: "Main and the PR edit different files, so GitHub's merge never conflicts. Other event types are not generated. Renames and file modes are the Git oracle's.",
  },
  owns: ["src/source-comparison.ts#githubSourceComparison"],
  timeout: 300_000,
  histories: {
    arbitrary: githubHistory,
    runs: 40, fixedSeeds: [20261205],
    states: ["push", "pull_request at head", "pull_request at merge", "merge_group", "unknown", "main moved on", "stale base SHA", "nothing changed"],
    constructed: [
      { name: "PR at the merge commit while main moved on", enters: ["pull_request at merge", "main moved on"], build: () => H({}) },
      { name: "PR at its head while main moved on", enters: ["pull_request at head", "main moved on"], build: () => H({ checkout: "head" }) },
      { name: "a stale base SHA", enters: ["pull_request at merge", "main moved on", "stale base SHA"], build: () => H({ base: "branch point" }) },
      { name: "merge_commit_sha is null", enters: ["unknown"], build: () => H({ corruption: "missing" }) },
      { name: "GITHUB_SHA is not the merge commit", enters: ["unknown"], build: () => H({ revision: "other" }) },
      { name: "a PR that reverts itself", enters: ["pull_request at head", "nothing changed"], build: () =>
        H({ checkout: "head", pr: [[{ file: 0, value: 1 }], [{ file: 0, value: null }]], mainBefore: [] }) },
      { name: "a push", enters: ["push", "main moved on"], build: () => H({ event: "push", base: "branch point" }) },
      { name: "a new branch push", enters: ["unknown"], build: () => H({ event: "push", corrupt: "base", corruption: "zeros" }) },
      { name: "a merge group", enters: ["merge_group", "main moved on"], build: () => H({ event: "merge_group" }) },
      { name: "an uppercase head SHA", enters: ["unknown"], build: () => H({ corrupt: "head", corruption: "uppercase" }) },
      { name: "a local replay of a PR payload at its head", enters: ["pull_request at head", "main moved on"], build: () => H({ checkout: "head", revision: "absent" }) },
      { name: "a local replay of a PR payload elsewhere", enters: ["unknown"], build: () => H({ checkout: "head", revision: "absent, elsewhere" }) },
      { name: "a local replay of a push elsewhere", enters: ["unknown"], build: () => H({ event: "push", revision: "absent, elsewhere" }) },
      { name: "a local replay of a merge group", enters: ["merge_group", "main moved on"], build: () => H({ event: "merge_group", revision: "absent" }) },
      { name: "a null pull_request", enters: ["unknown"], build: () => H({ corruption: "null event object" }) },
      { name: "a null push payload", enters: ["unknown"], build: () => H({ event: "push", corruption: "null event object" }) },
      { name: "a null merge_group", enters: ["unknown"], build: () => H({ event: "merge_group", corruption: "null event object" }) },
      { name: "a push whose own fields are bad, carrying other events' fields", enters: ["unknown"],
        build: () => H({ event: "push", extra: true, corrupt: "base", corruption: "zeros" }) },
      { name: "a merge group whose own fields are bad, carrying a pull request", enters: ["unknown"],
        build: () => H({ event: "merge_group", extra: true, corrupt: "head", corruption: "short" }) },
      { name: "workflow_dispatch with a push-shaped payload", enters: ["unknown"], build: () => H({ event: "workflow_dispatch" }) },
    ],
  },
  model: h => owed(h),
  reached: (h, _trace, expected) => states(h, expected as Owed),
  driver,
  check: (_h, trace: ReadonlyArray<Observation>, expected) => {
    const seen = (c: string) => trace.find(o => o.checkpoint === c)?.value
    return differs("changes", LAW, seen("changes"), expected) ?? differs("head is the checkout", LAW, seen("head is the checkout"), true) ?? pass
  },
  calibrations: [
    { name: "a merge-commit checkout drops main's newer files", law: LAW, history: { constructed: "a stale base SHA" },
      corrupt: trace => trace.map(o => o.checkpoint === "changes" ? { ...o, value: { status: "known", paths: ["p/0.txt", "p/1.txt"] } } : o) },
    { name: "null merge_commit_sha treated as known", law: LAW, history: { constructed: "merge_commit_sha is null" },
      corrupt: trace => trace.map(o => o.checkpoint === "changes" ? { ...o, value: { status: "known", paths: [] } } : o) },
  ],
})
