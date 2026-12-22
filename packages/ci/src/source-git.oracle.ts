/**
 * This oracle owns what `source.changes()` reports when no provider answers and
 * effect-ci asks Git itself: the committed diff between two revisions of a real
 * repository, checked on the returned `SourceChanges`. It owns
 * `src/source-changes.ts#gitSourceChangesCommand`, `#parseGitSourceChanges` and
 * the Git fallback in `#makeSourceQueries`.
 *
 * ```ts
 * changes({ base: "main", mergeBase: true }) // → the branch's own files, after main was merged in
 * changes({ base: before, head: after })     // → every file that differs, after a force-push too
 * changes({ base })                          // → { status: "unknown" } when base is not in a shallow clone
 * changes({ base })                          // → { status: "unknown" } with an untracked file in the checkout
 * parseGitSourceChanges({ stdout: `${a}\0${b}\0x\0`, exitCode: 0 }) // → known ["x"]
 * ```
 *
 * After `main` is merged into a feature branch, a pull request's comparison must
 * still name only the branch's own files: the merge base moves to the merged
 * commit, so `main`'s files drop out. A direct comparison against `main` would
 * name them too.
 *
 * Three parts decide the report. The trees: the files, contents and executable
 * bits of each commit. The graph: which commit descends from which, so a merge
 * base is a best common ancestor. The checkout: whether the working tree is
 * clean in its tracked files, and which commit it has.
 *
 * For every clean checkout at `head` and every comparison whose revisions
 * resolve, `changes()` is known, with `head` the checked-out commit, `base` the
 * given base or, with `mergeBase`, one of the best common ancestors of base and
 * head, and `paths` exactly the files whose content or mode differ between the
 * two trees; a rename counts on both sides (SOURCE.md § changes; the Git tests
 * in source-changes.test.ts). Ignored files do not count. For every comparison
 * where a tracked file is modified, staged or deleted, an untracked file exists
 * (it may be an input the commits do not record, so nothing proves the work
 * would be the same), `head` is not the checked-out commit, or
 * a revision does not resolve (absent, not fetched in a shallow clone, or a ref
 * that tries to inject a command), `changes()` is unknown `unavailable`, and the
 * repository's status is unchanged. `parseGitSourceChanges` reads back exactly
 * the query's own format: two lowercase 40- or 64-hex revisions and
 * NUL-terminated repository paths, fewer than 3,000 of them, as a sorted set;
 * anything else is unknown.
 * `gitSourceChangesCommand` refuses a comparison that `SourceComparison`
 * rejects, or with an empty revision or a control character.
 *
 * The model replays the history on in-memory trees and its own commit graph and
 * never runs Git; a whole-file three-way merge stands for Git's merge, squash
 * and rebase, and `resolve` drops any merge or rebase whose outcome that rule
 * cannot predict (a conflict, two merge bases that disagree, merges inside a
 * rebased range). The driver replays the same history with real Git in a
 * temporary repository, records each snapshot's commit id as environment input,
 * then calls `changes()` through a real workflow. Hosts use either the default
 * local executor or one that validates the required CommandExecutionRequest
 * fields before running the real shell command. Both owe the same diff; the
 * check accepts any best merge base, without prescribing internal step names.
 *
 * Limits: submodules and symlinks are not generated. Content merges inside one
 * file are not generated: every file holds one line.
 */
import { differs, oracleProperty, pass, violation, type Observation, type Verdict } from "@tanstack/oracles"
import * as Effect from "effect/Effect"
import * as fc from "fast-check"
import { execFileSync, spawnSync } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import type * as CI from "./index.ts"

const DECISION = "Decision by Eric Clemmons (GitHub ericclemmons), 2026-12-05"
const loadCI = () => import("./index.ts")
const loadSourceChanges = () => import("./source-changes.ts")

// ---------------------------------------------------------------------------
// Histories: actions on two branches. Each branch edits only its own files, so
// a conflict can come only from a squash that a later merge meets again.

type Branch = "main" | "feature"
const FILES: Record<Branch, ReadonlyArray<string>> = {
  main: ["m/a.txt", "m/line\nbreak.txt", "m/é x.txt", "m/sub/deep.txt"],
  feature: ["f/-dash.txt", "f/quote'\".txt", "f/back\\slash.txt", "f/sub/x.txt"],
}
interface Edit { readonly file: number; readonly op: "write" | "delete" | "chmod"; readonly value: number }
type Action =
  | { readonly kind: "commit"; readonly edits: ReadonlyArray<Edit> }
  | { readonly kind: "switch" }
  | { readonly kind: "merge"; readonly at: number }
  | { readonly kind: "squash" }
  | { readonly kind: "rebase" }
  | { readonly kind: "reset"; readonly back: number }
type BaseChoice =
  | { readonly kind: "snapshot"; readonly at: number; readonly branch: Branch }
  | { readonly kind: "branch" }
  | { readonly kind: "missing" }
  | { readonly kind: "injection" }
interface GitHistory {
  readonly format: "sha1" | "sha256"
  readonly actions: ReadonlyArray<Action>
  readonly base: BaseChoice
  readonly mergeBase: boolean
  readonly head: "omit" | "current" | { readonly at: number; readonly branch: Branch }
  readonly dirt: "clean" | "untracked" | "ignored" | "modified" | "staged" | "deleted"
  readonly clone: "full" | "shallow"
  /** How the host names the checked-out source; both are queried with Git. */
  readonly reference: "local" | "git"
  readonly executor: "local" | "validated"
}

const edit = fc.record<Edit>({ file: fc.nat({ max: 3 }), op: fc.constantFrom("write", "write", "delete", "chmod"), value: fc.nat({ max: 3 }) })
const action: fc.Arbitrary<Action> = fc.oneof(
  { weight: 4, arbitrary: fc.record({ kind: fc.constant("commit" as const), edits: fc.array(edit, { minLength: 1, maxLength: 3 }) }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("switch" as const) }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("merge" as const), at: fc.nat({ max: 12 }) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("squash" as const) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("rebase" as const) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("reset" as const), back: fc.integer({ min: 1, max: 3 }) }) },
)
const branch = fc.constantFrom<Branch>("main", "feature")
const gitHistory: fc.Arbitrary<GitHistory> = fc.record({
  format: fc.constantFrom<GitHistory["format"]>("sha1", "sha1", "sha1", "sha256"),
  actions: fc.array(action, { maxLength: 10 }),
  base: fc.oneof(
    { weight: 6, arbitrary: fc.record({ kind: fc.constant("snapshot" as const), at: fc.nat({ max: 12 }), branch }) },
    { weight: 2, arbitrary: fc.record({ kind: fc.constant("branch" as const) }) },
    { weight: 1, arbitrary: fc.record({ kind: fc.constant("missing" as const) }) },
    { weight: 1, arbitrary: fc.record({ kind: fc.constant("injection" as const) }) },
  ),
  mergeBase: fc.boolean(),
  head: fc.oneof(
    { weight: 4, arbitrary: fc.constant("omit" as const) },
    { weight: 2, arbitrary: fc.constant("current" as const) },
    { weight: 1, arbitrary: fc.record({ at: fc.nat({ max: 12 }), branch }) },
  ),
  dirt: fc.constantFrom<GitHistory["dirt"]>("clean", "clean", "clean", "untracked", "ignored", "modified", "staged", "deleted"),
  clone: fc.constantFrom<GitHistory["clone"]>("full", "full", "full", "full", "shallow"),
  reference: fc.constantFrom<GitHistory["reference"]>("local", "git"),
  executor: fc.constantFrom<GitHistory["executor"]>("local", "validated"),
})

// ---------------------------------------------------------------------------
// Model: trees and a commit graph. Pure; never runs Git.

interface Entry { readonly content: string; readonly exec: boolean }
type Tree = ReadonlyMap<string, Entry>
interface Node { readonly id: number; readonly parents: ReadonlyArray<number>; readonly tree: Tree }
const INITIAL: Tree = new Map([[".gitignore", { content: "ignored/\n", exec: false }], ["README.md", { content: "r\n", exec: false }]])

const same = (a: Entry | undefined, b: Entry | undefined) => a?.content === b?.content && a?.exec === b?.exec
const sameTree = (a: Tree, b: Tree) => a.size === b.size && [...a].every(([path, entry]) => same(entry, b.get(path)))
/** Files whose content or mode differ, or that exist on one side only. */
const treeDiff = (a: Tree, b: Tree) => [...new Set([...a.keys(), ...b.keys()])].filter(path => !same(a.get(path), b.get(path))).sort()

class Graph {
  readonly nodes: Array<Node> = [{ id: 0, parents: [], tree: INITIAL }]
  add(parents: ReadonlyArray<number>, tree: Tree) { const node = { id: this.nodes.length, parents, tree }; this.nodes.push(node); return node.id }
  ancestors(id: number): Set<number> {
    const seen = new Set<number>(), stack = [id]
    while (stack.length) { const next = stack.pop()!; if (!seen.has(next)) { seen.add(next); stack.push(...this.nodes[next]!.parents) } }
    return seen
  }
  /** Best common ancestors: common ancestors that are not an ancestor of another one. */
  mergeBases(a: number, b: number): Array<number> {
    const left = this.ancestors(a), common = [...this.ancestors(b)].filter(id => left.has(id))
    return common.filter(id => !common.some(other => other !== id && this.ancestors(other).has(id)))
  }
}
/** Whole-file three-way merge; undefined on a conflict. */
const merge3 = (base: Tree, ours: Tree, theirs: Tree): Tree | undefined => {
  const out = new Map<string, Entry>()
  for (const path of new Set([...base.keys(), ...ours.keys(), ...theirs.keys()])) {
    const b = base.get(path), o = ours.get(path), t = theirs.get(path)
    const pick = same(o, t) || same(t, b) ? o : same(o, b) ? t : "conflict"
    if (pick === "conflict") return undefined
    if (pick) out.set(path, pick)
  }
  return out
}
const mergeAgainst = (graph: Graph, ours: number, theirs: number): Tree | undefined => {
  const bases = graph.mergeBases(ours, theirs)
  const results = bases.map(base => merge3(graph.nodes[base]!.tree, graph.nodes[ours]!.tree, graph.nodes[theirs]!.tree))
  const first = results[0]
  return first && results.every(result => result && sameTree(result, first)) ? first : undefined
}

/** One resolved step: what the driver runs, and the snapshot after it. */
type Step =
  | { readonly kind: "commit"; readonly writes: ReadonlyArray<readonly [string, Entry | undefined]> }
  | { readonly kind: "switch" } | { readonly kind: "merge"; readonly at: number } | { readonly kind: "squash" }
  | { readonly kind: "rebase" } | { readonly kind: "reset"; readonly back: number }
interface Snapshot { readonly main: number; readonly feature: number; readonly current: Branch }
interface GitPlan {
  readonly history: GitHistory
  readonly steps: ReadonlyArray<Step>
  readonly snapshots: ReadonlyArray<Snapshot>
  readonly graph: Graph
}
const other = (b: Branch): Branch => b === "main" ? "feature" : "main"

/** Replays the history on the model, keeping only steps whose Git outcome the model predicts. */
const resolveGit = (history: GitHistory): GitPlan => {
  const graph = new Graph(), steps: Array<Step> = []
  let tips: Record<Branch, number> = { main: 0, feature: 0 }, current: Branch = "main"
  const snapshots: Array<Snapshot> = [{ ...tips, current }]
  const keep = (step: Step) => { steps.push(step); snapshots.push({ ...tips, current }) }
  for (const act of history.actions) {
    const tip = tips[current], tree = graph.nodes[tip]!.tree
    switch (act.kind) {
      case "commit": {
        const next = new Map(tree), writes: Array<readonly [string, Entry | undefined]> = []
        for (const e of act.edits) {
          const path = FILES[current][e.file]!, old = next.get(path)
          const entry = e.op === "write" ? { content: `v${e.value}\n`, exec: old?.exec ?? false }
            : e.op === "chmod" ? old && { ...old, exec: !old.exec } : undefined
          if (e.op !== "write" && !old) continue
          if (entry) next.set(path, entry); else next.delete(path)
          writes.push([path, entry])
        }
        if (sameTree(next, tree)) continue
        tips = { ...tips, [current]: graph.add([tip], next) }
        keep({ kind: "commit", writes })
        break
      }
      case "switch": current = other(current); keep({ kind: "switch" }); break
      case "merge": {
        const theirs = snapshots[act.at % snapshots.length]![other(current)]
        if (graph.ancestors(tip).has(theirs)) continue // already up to date: Git makes no commit
        const merged = mergeAgainst(graph, tip, theirs)
        if (!merged) continue
        tips = { ...tips, [current]: graph.add([tip, theirs], merged) }
        keep({ kind: "merge", at: act.at % (snapshots.length) })
        break
      }
      case "squash": {
        const theirs = tips[other(current)]
        const merged = mergeAgainst(graph, tip, theirs)
        if (!merged || sameTree(merged, tree)) continue
        tips = { ...tips, [current]: graph.add([tip], merged) }
        keep({ kind: "squash" })
        break
      }
      case "rebase": {
        const onto = tips[other(current)], bases = graph.mergeBases(tip, onto)
        if (bases.length !== 1 || bases[0] === onto) continue // up to date, or more than one base
        const range: Array<number> = []
        for (let id = tip; id !== bases[0]; id = graph.nodes[id]!.parents[0]!) {
          if (graph.nodes[id]!.parents.length !== 1) { range.length = 0; range.push(-1); break }
          range.unshift(id)
        }
        if (range[0] === -1) continue
        let newTip = onto, ok = true
        for (const id of range) {
          const node = graph.nodes[id]!, before = graph.nodes[node.parents[0]!]!.tree, onTree = graph.nodes[newTip]!.tree
          const changed = treeDiff(before, node.tree)
          if (changed.some(path => !same(onTree.get(path), before.get(path)))) { ok = false; break }
          const next = new Map(onTree)
          for (const path of changed) { const entry = node.tree.get(path); if (entry) next.set(path, entry); else next.delete(path) }
          newTip = graph.add([newTip], next)
        }
        if (!ok) continue // a replayed commit would conflict: the model cannot predict Git here
        tips = { ...tips, [current]: newTip }
        keep({ kind: "rebase" })
        break
      }
      case "reset": {
        let id = tip, back = 0
        for (; back < act.back && graph.nodes[id]!.parents.length; back++) id = graph.nodes[id]!.parents[0]!
        if (id === tip) continue
        tips = { ...tips, [current]: id }
        keep({ kind: "reset", back })
        break
      }
    }
  }
  return { history, steps, snapshots, graph }
}

const last = <A>(items: ReadonlyArray<A>) => items[items.length - 1]!
const snapshotAt = (plan: GitPlan, at: number) => plan.snapshots[at % plan.snapshots.length]!
const headNode = (plan: GitPlan) => { const s = last(plan.snapshots); return s[s.current] }
const otherBranch = (plan: GitPlan) => other(last(plan.snapshots).current)

/** The commit a base choice names in the model, or undefined when it does not resolve. */
const baseNode = (plan: GitPlan): number | undefined => {
  const { base, clone } = plan.history, head = headNode(plan)
  const node = base.kind === "snapshot" ? snapshotAt(plan, base.at)[base.branch]
    : base.kind === "branch" ? last(plan.snapshots)[otherBranch(plan)] : undefined
  // A depth-1 clone has only the head commit, and no ref for the other branch.
  if (clone === "shallow" && (base.kind === "branch" || node !== head)) return undefined
  return node
}
const headChoiceNode = (plan: GitPlan) => {
  const head = plan.history.head
  return head === "omit" || head === "current" ? headNode(plan) : snapshotAt(plan, head.at)[head.branch]
}

type Owed =
  | { readonly status: "known"; readonly head: number; readonly options: ReadonlyArray<{ readonly base: number; readonly paths: ReadonlyArray<string> }> }
  | { readonly status: "unknown" }
/** G1 and G2. */
const owed = (plan: GitPlan): Owed => {
  const { dirt, mergeBase } = plan.history, head = headNode(plan), base = baseNode(plan)
  if (dirt === "modified" || dirt === "staged" || dirt === "deleted" || dirt === "untracked") return { status: "unknown" }
  if (base === undefined || headChoiceNode(plan) !== head) return { status: "unknown" }
  const bases = mergeBase ? plan.graph.mergeBases(base, head) : [base]
  return { status: "known", head, options: bases.map(id => ({ base: id, paths: treeDiff(plan.graph.nodes[id]!.tree, plan.graph.nodes[head]!.tree) })) }
}

// ---------------------------------------------------------------------------
// Driver: replay with real Git, record snapshot commit ids, call changes().

const run = (cwd: string, args: ReadonlyArray<string>) =>
  execFileSync("git", ["-c", "user.email=oracle@example.invalid", "-c", "user.name=oracle", "-c", "commit.gpgsign=false",
    "-c", "protocol.file.allow=always", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
    // Fixed dates: a commit id depends on its time, and every run of a history must record the same ids.
    env: { ...process.env, GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z" } }).trim()
const writeEntry = (dir: string, path: string, entry: Entry | undefined) => {
  const file = join(dir, path)
  if (!entry) return rmSync(file, { force: true })
  mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, entry.content); chmodSync(file, entry.exec ? 0o755 : 0o644)
}
const INJECTION = "x'; touch injected; #"
const MISSING = "0123456789abcdef0123456789abcdef01234567"

const driveGit = async (plan: GitPlan, observe: (checkpoint: string, value: unknown) => void) => {
  const origin = mkdtempSync(join(tmpdir(), "oracle-git-"))
  const clone = plan.history.clone === "shallow" ? mkdtempSync(join(tmpdir(), "oracle-git-clone-")) : undefined
  try {
    run(origin, ["init", "-q", "-b", "main", ...(plan.history.format === "sha256" ? ["--object-format=sha256"] : [])])
    for (const [path, entry] of INITIAL) writeEntry(origin, path, entry)
    run(origin, ["add", "-A"]); run(origin, ["commit", "-q", "-m", "s0"]); run(origin, ["branch", "feature"])
    const shas: Array<Record<Branch, string>> = [{ main: run(origin, ["rev-parse", "main"]), feature: run(origin, ["rev-parse", "feature"]) }]
    plan.steps.forEach((step, i) => {
      const s = plan.snapshots[i + 1]!, from = plan.snapshots[i]!
      switch (step.kind) {
        case "commit": for (const [path, entry] of step.writes) writeEntry(origin, path, entry)
          run(origin, ["add", "-A"]); run(origin, ["commit", "-q", "-m", `s${i + 1}`]); break
        case "switch": run(origin, ["checkout", "-q", s.current]); break
        case "merge": run(origin, ["merge", "-q", "--no-ff", "--no-edit", "-m", `s${i + 1}`, shas[step.at]![other(from.current)]]); break
        case "squash": run(origin, ["merge", "-q", "--squash", other(from.current)]); run(origin, ["commit", "-q", "-m", `s${i + 1}`]); break
        case "rebase": run(origin, ["rebase", "-q", other(from.current)]); break
        case "reset": run(origin, ["reset", "-q", "--hard", `HEAD~${step.back}`]); break
      }
      shas.push({ main: run(origin, ["rev-parse", "main"]), feature: run(origin, ["rev-parse", "feature"]) })
    })
    // Environment input, not production output: which commit id each model snapshot has.
    observe("snapshots", shas)
    const dir = clone ?? origin
    if (clone) run(tmpdir(), ["clone", "-q", "--depth", "1", `file://${origin}`, clone])
    const dirt = plan.history.dirt
    if (dirt === "untracked") writeFileSync(join(dir, "notes.tmp"), "x")
    if (dirt === "ignored") { mkdirSync(join(dir, "ignored"), { recursive: true }); writeFileSync(join(dir, "ignored/out.js"), "x") }
    if (dirt === "modified" || dirt === "staged") writeFileSync(join(dir, "README.md"), "changed\n")
    if (dirt === "staged") run(dir, ["add", "README.md"])
    if (dirt === "deleted") unlinkSync(join(dir, "README.md"))

    const last = shas[shas.length - 1]!, current = plan.snapshots[plan.snapshots.length - 1]!.current
    const b = plan.history.base
    const base = b.kind === "snapshot" ? shas[b.at % shas.length]![b.branch] : b.kind === "branch" ? other(current)
      : b.kind === "missing" ? MISSING : INJECTION
    const h = plan.history.head
    const head = h === "omit" ? undefined : h === "current" ? last[current] : shas[h.at % shas.length]![h.branch]
    const comparison: CI.SourceComparison = { base, ...(head ? { head } : {}), ...(plan.history.mergeBase ? { mergeBase: true } : {}) }

    const status = () => run(dir, ["status", "--porcelain=v1", "--ignored", "-z", "--untracked-files=all"])
    const before = status()
    const ci = await loadCI().catch(() => undefined)
    if (!ci) return observe("report", "the module failed to load")
    // CommandExecutionRequest requires these fields. A host may reject an
    // incomplete envelope even when the default local executor ignores it.
    // Rejection flows through production's Effect error handling into the
    // returned report; only checkGit judges whether that report is owed.
    const executor: CI.CommandExecutor = { execute: request => Effect.try({
      try: () => {
        if (typeof request.workflowId !== "string" || typeof request.stepId !== "string" ||
          typeof request.options !== "object" || request.options === null || typeof request.onOutput !== "function")
          throw new Error("Incomplete CommandExecutionRequest")
        const result = spawnSync("/bin/sh", ["-c", request.command], {
          cwd: request.workspace.cwd, encoding: "utf8", timeout: 10_000,
        })
        if (result.error) throw result.error
        request.onOutput("stdout", result.stdout)
        request.onOutput("stderr", result.stderr)
        return { stdout: result.stdout, stderr: result.stderr, exitCode: result.status ?? 1 }
      },
      catch: () => new ci.CommandError(request.stepId, request.command, request.workspace.cwd, 1),
    }) }
    const workflow = ci.workflow("git-oracle", function* () { return yield* (yield* ci.Source).changes(comparison) })
    try {
      const result = await ci.runPromise(workflow, { output: "silent",
        ...(plan.history.executor === "validated" ? { executor } : {}),
        source: { checkout: Effect.sync(() => ci.Workspace.local(dir)), reference: plan.history.reference === "git"
          ? { kind: "git", repository: dir, revision: last[current]! } : { kind: "local", path: dir } } })
      // `base` and `head` note that they were read, so they are getters: copy what they hold.
      observe("report", { ...result.value })
    } catch (error) { observe("report", `throws: ${String(error)}`) }
    observe("status unchanged", status() === before && !existsSync(join(dir, "injected")))
  } finally {
    rmSync(origin, { recursive: true, force: true })
    if (clone) rmSync(clone, { recursive: true, force: true })
  }
}

const seen = (trace: ReadonlyArray<Observation>, checkpoint: string) => trace.find(o => o.checkpoint === checkpoint)?.value
const LAW_DIFF = "the committed diff"
const LAW_UNKNOWN = "unverifiable means unknown"
const checkGit = (plan: GitPlan, trace: ReadonlyArray<Observation>, expected: Owed): Verdict => {
  const shas = seen(trace, "snapshots") as ReadonlyArray<Record<Branch, string>> | undefined
  const report = seen(trace, "report") as { status?: string; base?: string; head?: string; paths?: ReadonlyArray<string> } | undefined
  if (seen(trace, "status unchanged") !== true)
    return violation("status unchanged", "the repository's status changed, or an injected command ran", LAW_UNKNOWN)
  if (expected.status === "unknown")
    return differs("report", LAW_UNKNOWN, report, { status: "unknown", reason: "unavailable" }) ?? pass
  // A node's commit id: the first snapshot that holds it.
  const shaOf = (node: number) => {
    for (const [i, s] of plan.snapshots.entries()) for (const b of ["main", "feature"] as const) if (s[b] === node) return shas?.[i]?.[b]
    return undefined
  }
  const options = expected.options.map(o => ({ status: "known", base: shaOf(o.base), head: shaOf(expected.head), paths: o.paths }))
  const match = options.find(o => o.base === report?.base)
  return differs("report", LAW_DIFF, report, match ?? options[0]) ?? pass
}

// ---------------------------------------------------------------------------
// G1 and G2: the committed diff, and unknown when it cannot be verified.

const commit = (file: number, value: number, op: Edit["op"] = "write"): Action => ({ kind: "commit", edits: [{ file, op, value }] })
const base = (h: GitHistory): GitHistory => ({ ...h, format: "sha1", dirt: "clean", clone: "full", head: "omit", executor: "local" })

const gitStates = (plan: GitPlan): Array<string> => {
  const states: Array<string> = [], expected = owed(plan), h = plan.history
  const kinds = new Set(plan.steps.map(s => s.kind))
  if (expected.status === "known") {
    states.push("known")
    if (h.mergeBase && kinds.has("merge")) states.push("merge base after a merge")
    if (expected.options.length > 1) states.push("two merge bases")
    if (expected.options.some(o => o.paths.some(p => p.includes("\n") || p.includes("\\") || p.includes("'")))) states.push("odd names")
  } else states.push("unknown")
  if (kinds.has("squash")) states.push("squash")
  if (kinds.has("rebase")) states.push("rebase")
  if (kinds.has("reset")) states.push("reset")
  if (h.dirt === "untracked" || h.dirt === "ignored") states.push(`${h.dirt} file`)
  if (h.clone === "shallow") states.push("shallow clone")
  if (h.format === "sha256") states.push("sha256")
  if (h.reference === "git") states.push("git reference")
  if (h.base.kind === "injection") states.push("injection")
  states.push(h.executor === "local" ? "local executor" : `validated ${expected.status}`)
  return states
}

oracleProperty({
  id: "source-git/committed-diff",
  law: {
    statement: "For every clean checkout at head and every comparison whose revisions resolve, changes() is known with head the checked-out commit, base the given base or (with mergeBase) one of the best common ancestors, and paths exactly the files whose content or mode differ between the two trees, sorted; ignored files do not make a checkout dirty. Otherwise (a modified, staged or deleted tracked file, an untracked file, a head that is not checked out, a revision that does not resolve) changes() is unknown \"unavailable\", and the repository's status is unchanged.",
    authority: `packages/ci/SOURCE.md § changes; source-changes.test.ts "deleted paths, both sides of a rename, and unusual Git filenames remain matchable", "merge-base and direct comparisons differ after base-branch drift; unavailable baselines run", "a dirty checkout is unknown rather than an empty committed diff" (whose last step expects an untracked file to run the work). Untracked files are unknown until scenarios decide otherwise: ${DECISION}.`,
    limits: "Submodules, symlinks and line-level merges inside one file are not generated. Merges and rebases whose outcome a whole-file three-way merge cannot predict are dropped by resolve. The 3,000-path ceiling is the parse law's.",
  },
  owns: ["src/source-changes.ts#makeSourceQueries", "src/source-changes.ts#gitSourceChangesCommand", "src/source-changes.ts#parseGitSourceChanges"],
  timeout: 300_000,
  histories: {
    arbitrary: gitHistory,
    runs: 15, fixedSeeds: [20261205], bases: 1,
    states: ["known", "unknown", "merge base after a merge", "two merge bases", "squash", "rebase", "reset",
      "untracked file", "ignored file", "shallow clone", "sha256", "injection", "odd names", "git reference",
      "local executor", "validated known", "validated unknown"],
    constructed: [
      { name: "main merged into the branch", enters: ["known", "merge base after a merge", "odd names", "local executor"], build: (g): GitHistory => ({ ...base(g),
        actions: [commit(0, 1), { kind: "switch" }, commit(2, 1), { kind: "switch" }, commit(1, 2), { kind: "switch" },
          { kind: "merge", at: 5 }, commit(1, 3)],
        base: { kind: "branch" }, mergeBase: true }) },
      { name: "two merge bases", enters: ["known", "two merge bases"], build: (g): GitHistory => ({ ...base(g),
        actions: [commit(0, 1), { kind: "switch" }, commit(0, 1), { kind: "merge", at: 1 }, { kind: "switch" }, { kind: "merge", at: 3 },
          commit(1, 1), { kind: "switch" }, commit(2, 2)],
        base: { kind: "branch" }, mergeBase: true }) },
      { name: "squash", enters: ["known", "squash"], build: (g): GitHistory => ({ ...base(g),
        actions: [{ kind: "switch" }, commit(0, 1), commit(1, 2), commit(0, 3), { kind: "switch" }, { kind: "squash" }],
        base: { kind: "snapshot", at: 0, branch: "main" }, mergeBase: false }) },
      { name: "rebase", enters: ["known", "rebase"], build: (g): GitHistory => ({ ...base(g),
        actions: [{ kind: "switch" }, commit(3, 1), { kind: "switch" }, commit(3, 2), { kind: "switch" }, { kind: "rebase" }],
        base: { kind: "branch" }, mergeBase: true }) },
      { name: "force push", enters: ["known", "reset"], build: (g): GitHistory => ({ ...base(g),
        actions: [commit(0, 1), commit(1, 1), { kind: "reset", back: 1 }, commit(2, 2)],
        base: { kind: "snapshot", at: 2, branch: "main" }, mergeBase: false }) },
      { name: "untracked file", enters: ["unknown", "untracked file"], build: (g): GitHistory => ({ ...base(g),
        actions: [commit(0, 1)], base: { kind: "snapshot", at: 0, branch: "main" }, mergeBase: false, dirt: "untracked" }) },
      { name: "ignored file", enters: ["known", "ignored file"], build: (g): GitHistory => ({ ...base(g),
        actions: [commit(0, 1)], base: { kind: "snapshot", at: 0, branch: "main" }, mergeBase: false, dirt: "ignored" }) },
      { name: "shallow clone", enters: ["unknown", "shallow clone"], build: (g): GitHistory => ({ ...base(g),
        actions: [commit(0, 1), commit(1, 1)], base: { kind: "snapshot", at: 0, branch: "main" }, mergeBase: false, clone: "shallow" }) },
      { name: "a Git reference", enters: ["known", "git reference"], build: (g): GitHistory => ({ ...base(g), reference: "git",
        actions: [commit(0, 1)], base: { kind: "snapshot", at: 0, branch: "main" }, mergeBase: false }) },
      { name: "sha256", enters: ["known", "sha256"], build: (g): GitHistory => ({ ...base(g), format: "sha256",
        actions: [commit(0, 1)], base: { kind: "snapshot", at: 0, branch: "main" }, mergeBase: false }) },
      { name: "injection", enters: ["unknown", "injection"], build: (g): GitHistory => ({ ...base(g),
        actions: [commit(0, 1)], base: { kind: "injection" }, mergeBase: false }) },
      { name: "validated executor reads a committed diff", enters: ["known", "validated known", "odd names"], build: (g): GitHistory => ({ ...base(g),
        executor: "validated", actions: [commit(1, 1)], base: { kind: "snapshot", at: 0, branch: "main" }, mergeBase: false }) },
      { name: "validated executor refuses dirty evidence", enters: ["unknown", "validated unknown", "untracked file"], build: (g): GitHistory => ({ ...base(g),
        executor: "validated", actions: [commit(1, 1)], base: { kind: "snapshot", at: 0, branch: "main" }, mergeBase: false, dirt: "untracked" }) },
    ],
  },
  resolve: resolveGit,
  model: plan => owed(plan),
  reached: plan => gitStates(plan),
  driver: driveGit,
  check: checkGit,
  calibrations: [
    { name: "valid host loses the committed diff", law: LAW_DIFF, history: { constructed: "validated executor reads a committed diff" },
      corrupt: trace => trace.map(o => o.checkpoint === "report" ? { ...o, value: { status: "unknown", reason: "unavailable" } } : o) },
    { name: "main's files leak into the PR", law: LAW_DIFF, history: { constructed: "main merged into the branch" },
      corrupt: trace => trace.map(o => o.checkpoint !== "report" ? o
        : { ...o, value: { ...(o.value as object), paths: [...(o.value as { paths: Array<string> }).paths, "m/a.txt"].sort() } }) },
    { name: "untracked file ignored", law: LAW_UNKNOWN, history: { constructed: "untracked file" },
      corrupt: trace => trace.map(o => o.checkpoint === "report" ? { ...o, value: { status: "known", base: "0".repeat(40), head: "0".repeat(40), paths: [] } } : o) },
  ],
})

// ---------------------------------------------------------------------------
// G3: parseGitSourceChanges reads back exactly the query's own format.

const REVISIONS = { sha1: "a".repeat(40), sha256: "c".repeat(64), upper: "A".repeat(40), short: "abc1234", empty: "", word: "main" } as const
const PATHS = ["x", "y/z", "line\nbreak", "é x", "", "/abs", "a/../b", "./a"] as const
interface ParseHistory {
  readonly exitCode: 0 | 1
  readonly base: keyof typeof REVISIONS
  readonly head: keyof typeof REVISIONS
  readonly paths: ReadonlyArray<typeof PATHS[number]>
  readonly ending: "nul" | "truncated" | "newline"
  /** Extra synthetic paths, to reach the 3,000-path ceiling. */
  readonly bulk: 0 | 2999 | 3000
}
const CEILING = 3000
const allPaths = (h: ParseHistory) => [...h.paths, ...Array.from({ length: h.bulk }, (_, i) => `bulk/${i}`)]
const outputOf = (h: ParseHistory) => {
  const fields = [REVISIONS[h.base], REVISIONS[h.head], ...allPaths(h)]
  const body = fields.join("\0")
  return h.ending === "nul" ? `${body}\0` : h.ending === "newline" ? `${body}\0\n` : body
}
const repositoryPath = (path: string) => path !== "" && !path.startsWith("/") && path.split("/").every(p => p !== "." && p !== "..")
const revision = (value: string) => /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value)

oracleProperty({
  id: "source-git/parse",
  law: {
    statement: "For every Git output, parseGitSourceChanges is known exactly when the exit code is 0 and the output is two lowercase 40- or 64-hex revisions followed by fewer than 3,000 repository paths, every field NUL-terminated; it then reports those revisions and the paths sorted without duplicates. Every other output is unknown \"unavailable\".",
    authority: `The query's own output format in src/source-changes.ts (gitSourceChangesCommand: printf '%s\\0%s\\0' base head, then git diff --name-only -z); packages/cloudflare/src/index.ts parses a container's output with it. 3,000 paths is GitHub's cap on a comparison's file list, so a list that long may be missing changes: ${DECISION}.`,
    limits: "Paths are counted as listed, before duplicates are removed.",
  },
  owns: ["src/source-changes.ts#parseGitSourceChanges"],
  histories: {
    arbitrary: fc.record<ParseHistory>({
      exitCode: fc.constantFrom<0 | 1>(0, 0, 0, 1),
      base: fc.constantFrom<ParseHistory["base"]>("sha1", "sha1", "sha256", "upper", "short", "empty", "word"),
      head: fc.constantFrom<ParseHistory["head"]>("sha1", "sha1", "sha256", "upper", "short", "empty", "word"),
      paths: fc.array(fc.constantFrom(...PATHS), { maxLength: 5 }),
      ending: fc.constantFrom<ParseHistory["ending"]>("nul", "nul", "nul", "truncated", "newline"),
      bulk: fc.constantFrom<ParseHistory["bulk"]>(0, 0, 0, 0, 2999, 3000),
    }),
    runs: 200, fixedSeeds: [20261205],
    states: ["known", "unknown", "just under the ceiling", "at the ceiling"],
    constructed: [
      { name: "two paths", enters: ["known"], build: (): ParseHistory => ({ exitCode: 0, base: "sha1", head: "sha256", paths: ["y/z", "x", "y/z"], ending: "nul", bulk: 0 }) },
      { name: "truncated", enters: ["unknown"], build: (): ParseHistory => ({ exitCode: 0, base: "sha1", head: "sha1", paths: ["x"], ending: "truncated", bulk: 0 }) },
      { name: "just under the ceiling", enters: ["known", "just under the ceiling"], build: (): ParseHistory => ({ exitCode: 0, base: "sha1", head: "sha1", paths: [], ending: "nul", bulk: 2999 }) },
      { name: "at the ceiling", enters: ["unknown", "at the ceiling"], build: (): ParseHistory => ({ exitCode: 0, base: "sha1", head: "sha1", paths: [], ending: "nul", bulk: 3000 }) },
    ],
  },
  model: h => {
    // An empty last field left unterminated writes the same bytes as a terminated output without it.
    const same = h.ending === "truncated" && h.bulk === 0 && h.paths.at(-1) === ""
    const paths = same ? h.paths.slice(0, -1) : allPaths(h), ending = same ? "nul" : h.ending
    const valid = h.exitCode === 0 && ending === "nul" && revision(REVISIONS[h.base]) && revision(REVISIONS[h.head]) &&
      paths.length < CEILING && paths.every(repositoryPath)
    return valid ? { status: "known", base: REVISIONS[h.base], head: REVISIONS[h.head], paths: [...new Set(paths)].sort() }
      : { status: "unknown", reason: "unavailable" }
  },
  reached: (h, _trace, expected) => {
    const listed = allPaths(h).length
    return [(expected as { status: string }).status,
      ...(listed === CEILING ? ["at the ceiling"] : listed === CEILING - 1 ? ["just under the ceiling"] : [])]
  },
  driver: async (h, observe) => {
    const module = await loadSourceChanges().catch(() => undefined)
    try { observe("report", module ? module.parseGitSourceChanges({ stdout: outputOf(h), exitCode: h.exitCode }) : "the module failed to load") }
    catch (error) { observe("report", `throws: ${String(error)}`) }
  },
  check: (_h, trace, expected) => differs("report", "parsing Git's output", seen(trace, "report"), expected) ?? pass,
  calibrations: [{ name: "paths in output order", law: "parsing Git's output", history: { constructed: "two paths" },
    corrupt: trace => trace.map(o => o.checkpoint === "report" ? { ...o, value: { ...(o.value as object), paths: ["y/z", "x", "y/z"] } } : o) },
    { name: "a capped list reported known", law: "parsing Git's output", history: { constructed: "at the ceiling" },
      corrupt: trace => trace.map(o => o.checkpoint === "report" ? { ...o, value: { status: "known" } } : o) }],
})

// ---------------------------------------------------------------------------
// G4: gitSourceChangesCommand refuses comparisons it cannot quote safely.

const TEXTS = { main: "main", empty: "", newline: "main\nrm -rf /", tab: "a\tb", quote: "x'; touch injected; #", dash: "-x", long: "r".repeat(600), number: 42, absent: undefined } as const
interface CommandHistory {
  readonly base: keyof typeof TEXTS
  readonly head: keyof typeof TEXTS
  readonly mergeBase: "absent" | "true" | "false" | "yes"
  readonly revision: keyof typeof TEXTS
}
const comparisonOf = (h: CommandHistory) => ({
  ...(h.base === "absent" ? {} : { base: TEXTS[h.base] }),
  ...(h.head === "absent" ? {} : { head: TEXTS[h.head] }),
  ...(h.mergeBase === "absent" ? {} : { mergeBase: h.mergeBase === "yes" ? "yes" : h.mergeBase === "true" }),
})

oracleProperty({
  id: "source-git/command",
  law: {
    statement: "For every comparison and revision, gitSourceChangesCommand returns no command when SourceComparison rejects the comparison, or the base or the target revision (head, else the revision, else HEAD) is empty or holds a control character; otherwise, whatever its length, it returns a command.",
    authority: `${DECISION}: G4, with SourceComparison (law 7 of source-changed.oracle.ts) deciding the comparison's shape. Quoting: source-changes.test.ts "not-a-ref'; touch injected; #".`,
    limits: "What the command does is the committed-diff law's. Git's own limits on a ref name are Git's to report.",
  },
  owns: ["src/source-changes.ts#gitSourceChangesCommand"],
  histories: {
    arbitrary: fc.record<CommandHistory>({
      base: fc.constantFrom<CommandHistory["base"]>(...(Object.keys(TEXTS) as Array<keyof typeof TEXTS>)),
      head: fc.constantFrom<CommandHistory["head"]>("absent", "absent", ...(Object.keys(TEXTS) as Array<keyof typeof TEXTS>)),
      mergeBase: fc.constantFrom<CommandHistory["mergeBase"]>("absent", "true", "false", "yes"),
      revision: fc.constantFrom<CommandHistory["revision"]>("absent", "absent", ...(Object.keys(TEXTS) as Array<keyof typeof TEXTS>)),
    }),
    runs: 200, fixedSeeds: [20261205],
    states: ["command", "refused"],
    constructed: [
      { name: "plain", enters: ["command"], build: (): CommandHistory => ({ base: "main", head: "absent", mergeBase: "true", revision: "absent" }) },
      { name: "a 600-character base", enters: ["command"], build: (): CommandHistory => ({ base: "long", head: "absent", mergeBase: "absent", revision: "absent" }) },
      { name: "non-boolean mergeBase", enters: ["refused"], build: (): CommandHistory => ({ base: "main", head: "absent", mergeBase: "yes", revision: "absent" }) },
    ],
  },
  model: h => {
    const c = comparisonOf(h) as Record<string, unknown>
    const shape = typeof c.base === "string" && (!("head" in c) || typeof c.head === "string") && (!("mergeBase" in c) || typeof c.mergeBase === "boolean")
    const target = "head" in c ? c.head : h.revision === "absent" ? "HEAD" : TEXTS[h.revision]
    const safe = (v: unknown) => typeof v === "string" && v !== "" && !/[\x00-\x1f]/.test(v)
    return shape && safe(c.base) && safe(target) ? "command" : "refused"
  },
  reached: (_h, _trace, expected) => [expected as string],
  driver: async (h, observe) => {
    const module = await loadSourceChanges().catch(() => undefined)
    if (!module) return observe("command", "the module failed to load")
    try {
      const command = module.gitSourceChangesCommand(comparisonOf(h) as CI.SourceComparison, ...(h.revision === "absent" ? [] : [TEXTS[h.revision] as string]))
      observe("command", typeof command === "string" ? "command" : command === undefined ? "refused" : `returned ${typeof command}`)
    } catch (error) { observe("command", `throws: ${String(error)}`) }
  },
  check: (_h, trace, expected) => differs("command", "refuses an unsafe comparison", seen(trace, "command"), expected) ?? pass,
  calibrations: [{ name: "accepts a non-boolean mergeBase", law: "refuses an unsafe comparison", history: { constructed: "non-boolean mergeBase" },
    corrupt: trace => trace.map(o => o.checkpoint === "command" ? { ...o, value: "command" } : o) }],
})
