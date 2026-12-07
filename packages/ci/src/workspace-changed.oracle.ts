/**
 * This oracle owns what a deployment deploys and what `workspace.changed()`
 * answers about it: `directoryDeployment` in src/directory-deployment.ts (its
 * `publish`, `changes` and `read`) and the `workspace.changed` path through a
 * real workflow.
 *
 * ```ts
 * directoryDeployment({ paths: ["dist/**", "!dist/.env"] }).publish(ws)  // → deploys dist/, never dist/.env
 * directoryDeployment({ paths: ["dist"] }).publish(ws)                   // → deploys every file under dist/
 * workspace.changed(["dist/**"])  // → false only when dist/'s bytes match the last successful deploy
 * workspace.changed(["dist/**"])  // → true when only a copyright year in dist/index.html changed
 * ```
 *
 * `source.changed()` asks whether committed files differ between two commits.
 * `workspace.changed()` asks a different question: whether the deployable
 * bytes in the workspace, built output included, differ from what the last
 * successful deployment published. Source can be identical while the build
 * output differs (a timestamp, a copyright year), and then only
 * `workspace.changed()` is true. "Source changes and built-output changes
 * answer different questions" (WORKSPACE.md).
 *
 * Both read the same path list syntax with the same meaning. A file is
 * deployable when a positive pattern covers it (or the list has none) and no
 * `!` pattern does; a pattern covers a file it matches, or a file under a
 * directory it names: a pattern ending in `/` names directories, and so does
 * one whose last segment has no wildcard (`dist`).
 *
 * For every path list and every sequence of builds (files written, deleted,
 * made executable) and publishes (succeeding, refused for an empty selection,
 * or failing mid-way), `publish` deploys exactly the deployable files; a
 * refused or failed publish leaves the last successful deployment in place;
 * and `workspace.changed(paths)` is false exactly when the deployable files
 * have the same paths, bytes and executable bits as the last successful
 * deployment. It is true when there is none, when anything differs, when it is
 * asked about a different path list, or when the deployed baseline no longer
 * matches its manifest.
 *
 * The model replays the builds on an in-memory tree and decides coverage with
 * Effect's `Glob` plus the directory and exclusion rules. The driver writes a
 * real project directory, runs real workflows with the real provider, and
 * reads back what was deployed.
 *
 * A deployment never reads bytes from outside the workspace, and refuses rather
 * than truncates: symlinks, pipes, files over 16 MiB, more than 16 MiB in total
 * or more than 1000 files fail the publish and keep the last deployment.
 *
 * Limits: one hazard per location; a symlinked deployment directory and the
 * 10,000-entry walk limit are not generated. Planning is not driven.
 */
import { differs, oracleProperty, pass, type Observation } from "@tanstack/oracles"
import * as Glob from "effect/Glob"
import * as fc from "fast-check"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync, appendFileSync } from "node:fs"
import { execFileSync } from "node:child_process"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import type * as CI from "./index.ts"
import type * as Deployment from "./directory-deployment.ts"

const loadCI = (): Promise<typeof CI> => import("./index.ts")
const loadDeployment = (): Promise<typeof Deployment> => import("./directory-deployment.ts")
const LAW = "deploy and compare exactly the deployable bytes"

// ---------------------------------------------------------------------------
// Coverage: the rule users rely on, stated independently of src/paths.ts.

const hasWildcard = (segment: string) => {
  for (let i = 0; i < segment.length; i++) {
    if (segment[i] === "\\") i++
    else if ("*?[".includes(segment[i]!)) return true
  }
  return false
}
const covers = (pattern: string, path: string) => {
  const directoryOnly = pattern.endsWith("/"), core = directoryOnly ? pattern.slice(0, -1) : pattern
  const glob = Glob.make(core, { dot: true }), parts = path.split("/")
  const above = parts.slice(0, -1).map((_, i) => parts.slice(0, i + 1).join("/"))
  return (!directoryOnly && Glob.match(glob, path)) ||
    ((directoryOnly || !hasWildcard(core.split("/").at(-1)!)) && above.some(d => Glob.match(glob, d)))
}
const deployable = (patterns: ReadonlyArray<string>, path: string) => {
  const positives = patterns.filter(p => !p.startsWith("!")), negatives = patterns.filter(p => p.startsWith("!")).map(p => p.slice(1))
  return (!positives.length || positives.some(p => covers(p, path))) && !negatives.some(p => covers(p, path))
}

// Integrity: a deployment never reads bytes from outside the workspace, and refuses
// rather than truncates. The walk starts at each positive pattern's literal
// directory (the whole tree when a pattern starts with a wildcard, or there are
// no positive patterns) and refuses any symlink it meets, even an excluded one.
// It refuses a deployable file that is not a regular file, larger than 16 MiB,
// more than 16 MiB in total, or more than 1000 deployable files.
const HAZARD_PATH: Record<HazardKind, string> = { link: "link.html", fifo: "pipe.html", big: "big.html", heavy: "heavy/a.html", many: "many/f0.html" }
const MANY = 1001, BIG = 16 * 1024 * 1024 + 1
const walkRoots = (patterns: ReadonlyArray<string>) => {
  const positives = patterns.filter(p => !p.startsWith("!"))
  if (!positives.length) return [""]
  return positives.map(p => {
    const parts = p.replace(/\/$/, "").split("/"), first = parts.findIndex(hasWildcard)
    return (first < 0 ? parts : parts.slice(0, first)).join("/")
  })
}
const walked = (patterns: ReadonlyArray<string>, path: string) =>
  walkRoots(patterns).some(root => root === "" || path === root || path.startsWith(`${root}/`))
const unsafe = (patterns: ReadonlyArray<string>, hazards: ReadonlyMap<string, HazardKind>) => [...hazards].some(([where, kind]) => {
  const path = `${where}/${HAZARD_PATH[kind]}`
  return kind === "link" ? walked(patterns, path) : deployable(patterns, path)
})

// ---------------------------------------------------------------------------
// History.

const FILES = ["dist/index.html", "dist/.env", "dist/app.js", "dist/private/key.pem", "dist/a/b.css", "assets/logo.svg", "src/main.ts"] as const
const LISTS = [["dist/**"], ["dist"], ["dist/"], ["dist/**", "!dist/.env"], ["dist/**", "!dist/private/"], ["dist/*.html"],
  ["dist/**", "assets"], ["!src"], ["dist", "!dist/private", "!dist/.env"], ["**/*.html", "*/logo.svg"]] as const
const OTHER = ["src/**"] as const
interface Edit { readonly file: number; readonly value: 0 | 1 | 2 | null; readonly executable: boolean }
type HazardKind = "link" | "fifo" | "big" | "heavy" | "many"
type Hazard = { readonly kind: HazardKind; readonly where: "dist" | "src" } | "clear" | null
interface Step { readonly edits: ReadonlyArray<Edit>; readonly publish: "yes" | "no" | "fails"; readonly hazard: Hazard }
type Tamper = "file" | "delete" | "chmod" | "pointer" | "manifest" | "versions-link"
const TAMPERS: ReadonlyArray<Tamper> = ["file", "delete", "chmod", "pointer", "manifest", "versions-link"]
interface DeployHistory {
  readonly list: number
  readonly steps: ReadonlyArray<Step>
  readonly query: "same" | "other"
  readonly corrupt: Tamper | false
}
const edit = fc.record<Edit>({ file: fc.integer({ min: 0, max: FILES.length - 1 }),
  value: fc.constantFrom<Edit["value"]>(0, 1, 2, null), executable: fc.constantFrom(false, false, true) })
const deployHistory: fc.Arbitrary<DeployHistory> = fc.record<DeployHistory>({
  list: fc.integer({ min: 0, max: LISTS.length - 1 }),
  steps: fc.array(fc.record<Step>({ edits: fc.array(edit, { maxLength: 6 }),
    publish: fc.constantFrom<Step["publish"]>("yes", "yes", "no", "fails"),
    hazard: fc.oneof(
      { weight: 6, arbitrary: fc.constant<Hazard>(null) },
      { weight: 1, arbitrary: fc.constant<Hazard>("clear") },
      { weight: 3, arbitrary: fc.record({ kind: fc.constantFrom<HazardKind>("link", "fifo", "big", "heavy", "many"), where: fc.constantFrom<"dist" | "src">("dist", "src") }) },
    ) }), { minLength: 1, maxLength: 4 }),
  query: fc.constantFrom<DeployHistory["query"]>("same", "same", "same", "other"),
  corrupt: fc.oneof({ weight: 12, arbitrary: fc.constant<Tamper | false>(false) },
    ...TAMPERS.map(t => ({ weight: 1, arbitrary: fc.constant<Tamper | false>(t) }))),
})

// ---------------------------------------------------------------------------
// Model.

type Tree = ReadonlyMap<string, { readonly value: number; readonly executable: boolean }>
const applyEdits = (tree: Tree, edits: ReadonlyArray<Edit>): Tree => {
  const next = new Map(tree)
  for (const e of edits) e.value === null ? next.delete(FILES[e.file]!) : next.set(FILES[e.file]!, { value: e.value, executable: e.executable })
  return next
}
const select = (tree: Tree, patterns: ReadonlyArray<string>): Tree => new Map([...tree].filter(([p]) => deployable(patterns, p)))
const same = (a: Tree, b: Tree) => a.size === b.size && [...a].every(([p, f]) => b.get(p)?.value === f.value && b.get(p)?.executable === f.executable)
const content = (path: string, value: number) => `${path}:${value}`

const owed = (h: DeployHistory) => {
  const patterns = LISTS[h.list]!
  let tree: Tree = new Map(), last: Tree | null = null
  const hazards = new Map<string, HazardKind>()
  const steps: Array<{ changed: boolean; publish: string }> = []
  for (const step of h.steps) {
    tree = applyEdits(tree, step.edits)
    if (step.hazard === "clear") hazards.clear()
    else if (step.hazard) hazards.set(step.hazard.where, step.hazard.kind)
    const selected = select(tree, patterns), refuses = unsafe(patterns, hazards)
    // An unsafe workspace cannot be compared: the answer is unknown, so true.
    const changed = last === null || refuses || !same(selected, last)
    let publish = "skipped"
    // Unsafe input is refused first, then an empty selection; a failing publish changes nothing.
    if (step.publish !== "no" && refuses) publish = "failed"
    else if (step.publish !== "no" && !selected.size) publish = "refused"
    else if (step.publish === "fails") publish = "failed"
    else if (step.publish === "yes") { publish = "published"; last = selected }
    steps.push({ changed, publish })
  }
  const final = select(tree, patterns)
  const corrupted = h.corrupt && last !== null
  const query = h.query === "other" || corrupted || last === null || unsafe(patterns, hazards) || !same(final, last)
  const deployed = corrupted ? "unreadable" : Object.fromEntries(FILES.map(p => [p, last?.has(p) ? content(p, last.get(p)!.value) : null]))
  const present = [...hazards].map(([where, kind]) => ({ where, kind, refused: unsafe(patterns, new Map([[where, kind]])) }))
  return { steps, query, deployed, present }
}
type Owed = ReturnType<typeof owed>

const states = (h: DeployHistory, e: Owed) => {
  const s: string[] = []
  if (e.steps.some(st => st.publish === "published")) s.push("published")
  if (e.steps.some(st => st.publish === "refused")) s.push("refused empty")
  if (e.steps.some(st => st.publish === "failed")) s.push("failed publish")
  if (e.steps.some((st, i) => i > 0 && !st.changed)) s.push("unchanged after a deploy")
  if (h.query === "same" && !h.corrupt && e.steps.some(st => st.publish === "published") && !e.query) s.push("final unchanged")
  if (LISTS[h.list]!.some(p => p.startsWith("!"))) s.push("exclusion")
  if (LISTS[h.list]!.some(p => !p.startsWith("!") && !hasWildcard(p.replace(/\/$/, "").split("/").at(-1)!))) s.push("directory name")
  if (h.corrupt && e.deployed === "unreadable") s.push("corrupt baseline", `tampered ${h.corrupt}`)
  const hazardSteps = h.steps.map(st => st.hazard).filter(x => x && x !== "clear") as Array<{ kind: HazardKind }>
  for (const kind of new Set(hazardSteps.map(x => x.kind))) s.push(`hazard ${kind}`)
  if (e.present.some(x => x.refused)) s.push("unsafe refused")
  if (e.present.some(x => !x.refused)) s.push("hazard ignored")
  if (h.steps.some(st => st.hazard === "clear") && e.steps.some(st => st.publish === "failed")) s.push("cleared")
  return s
}

// ---------------------------------------------------------------------------
// Driver: a real project, real workflows, the real provider.

const driver = async (h: DeployHistory, observe: (checkpoint: string, value: unknown) => void) => {
  const root = mkdtempSync(join(tmpdir(), "oracle-deploy-")), project = join(root, "project"), destination = join(root, "production")
  const secret = join(root, "secret.txt")
  const patterns = [...LISTS[h.list]!]
  try {
    mkdirSync(project); writeFileSync(secret, "a secret outside the workspace")
    const clearAt = (where: string) => {
      for (const kind of Object.keys(HAZARD_PATH) as HazardKind[])
        rmSync(join(project, where, HAZARD_PATH[kind].split("/")[0]!), { recursive: true, force: true })
    }
    const plant = (hazard: Hazard) => {
      if (hazard === null) return
      if (hazard === "clear") { clearAt("dist"); clearAt("src"); return }
      clearAt(hazard.where)
      const file = join(project, hazard.where, HAZARD_PATH[hazard.kind])
      mkdirSync(dirname(file), { recursive: true })
      if (hazard.kind === "link") symlinkSync(secret, file)
      else if (hazard.kind === "fifo") execFileSync("mkfifo", [file])
      else if (hazard.kind === "big") writeFileSync(file, Buffer.alloc(BIG, 97))
      else if (hazard.kind === "heavy") for (const name of ["a", "b"]) writeFileSync(join(dirname(file), `${name}.html`), Buffer.alloc(9 * 1024 * 1024, 98))
      else for (let i = 0; i < MANY; i++) writeFileSync(join(dirname(file), `f${i}.html`), `<p>${i}</p>`)
    }
    const [ci, deployment] = await Promise.all([loadCI(), loadDeployment()]).catch(() => [undefined, undefined])
    if (!ci || !deployment) return observe("steps", "the module failed to load")
    const changed = async (query: ReadonlyArray<string>) => {
      const provider = deployment.directoryDeployment({ directory: destination, paths: patterns })
      const build = ci.action("build", () => function* () { return ci.Workspace.local(project) })
      const workflow = ci.workflow("site", function* () { return yield* (yield* build()).changed([...query]) })
      try { return (await ci.runPromise(workflow, { output: "silent", workspaceChanges: provider.changes })).value }
      catch (error) { return `throws: ${String((error as Error)?.message ?? error).split("\n")[0]}` }
    }
    const steps: Array<{ changed: unknown; publish: string }> = []
    for (const step of h.steps) {
      for (const e of step.edits) {
        const file = join(project, FILES[e.file]!)
        if (e.value === null) { try { unlinkSync(file) } catch { /* already absent */ } continue }
        mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, content(FILES[e.file]!, e.value))
        chmodSync(file, e.executable ? 0o755 : 0o644)
      }
      plant(step.hazard)
      const answer = await changed(patterns)
      let publish = "skipped"
      if (step.publish !== "no") {
        let lock: string | undefined
        if (step.publish === "fails") {
          // Another publication holds the lock: this one fails before it can replace anything.
          mkdirSync(destination, { recursive: true }); lock = join(realpathSync(destination), "publication.lock"); writeFileSync(lock, "busy")
        }
        const provider = deployment.directoryDeployment({ directory: destination, paths: patterns })
        try {
          await ci.runPromise(ci.workflow("publish", () => provider.publish(ci.Workspace.local(project))), { output: "silent" })
          publish = "published"
        } catch (error) {
          publish = String((error as Error)?.message ?? error).includes("Refusing an empty directory deployment") ? "refused" : "failed"
        } finally { if (lock) unlinkSync(lock) }
      }
      steps.push({ changed: answer, publish })
    }
    observe("steps", steps)
    if (h.corrupt) {
      // Tamper with the deployed store behind the manifest's back.
      const versions = join(destination, "versions")
      try {
        if (h.corrupt === "pointer") { if (existsSync(join(destination, "current.json"))) writeFileSync(join(destination, "current.json"), JSON.stringify({ version: 1, id: "not-a-version" })) }
        else if (h.corrupt === "versions-link") { renameSync(versions, `${versions}-real`); symlinkSync(`${versions}-real`, versions) }
        else for (const id of readdirSync(versions)) {
          if (h.corrupt === "manifest") { appendFileSync(join(versions, id, "manifest.json"), " "); continue }
          const files = readdirSync(join(versions, id, "files"), { recursive: true, withFileTypes: true }).filter(d => d.isFile())
          const first = files[0] && join(files[0].parentPath, files[0].name)
          if (!first) continue
          if (h.corrupt === "file") appendFileSync(first, "tampered")
          else if (h.corrupt === "delete") unlinkSync(first)
          else chmodSync(first, statSync(first).mode & 0o111 ? 0o600 : 0o700) // flip the executable bit
        }
      } catch { /* nothing deployed */ }
    }
    observe("query", await changed(h.query === "other" ? OTHER : patterns))
    const provider = deployment.directoryDeployment({ directory: destination, paths: patterns })
    try {
      const deployed: Record<string, string | null> = {}
      for (const path of FILES) {
        const bytes = await ci.runPromise(ci.workflow("read", () => provider.read(path)), { output: "silent" })
        deployed[path] = bytes.value === undefined ? null : new TextDecoder().decode(bytes.value as Uint8Array)
      }
      observe("deployed", deployed)
    } catch { observe("deployed", "unreadable") }
  } finally { rmSync(root, { recursive: true, force: true }) }
}

const write = (file: number, value: 0 | 1 | 2 | null = 0, executable = false): Edit => ({ file, value, executable })
const H = (list: number, steps: ReadonlyArray<Omit<Step, "hazard"> & { hazard?: Hazard }>, o: Partial<DeployHistory> = {}): DeployHistory =>
  ({ list, steps: steps.map(st => ({ edits: st.edits, publish: st.publish, hazard: st.hazard ?? null })), query: "same", corrupt: false, ...o })
const hazard = (kind: HazardKind, where: "dist" | "src" = "dist") => ({ kind, where })
/** Deploy, then plant a hazard and publish again. */
const planted = (list: number, kind: HazardKind, where: "dist" | "src") =>
  H(list, [{ edits: BUILD, publish: "yes" }, { edits: [write(0, 1)], publish: "yes", hazard: hazard(kind, where) }])
const BUILD = [write(0), write(1), write(2), write(3), write(5), write(6)]

oracleProperty({
  id: "workspace-changed/deployable-bytes",
  law: {
    statement: "For every path list and every sequence of builds and publishes, publish deploys exactly the deployable files (covered by a positive pattern, or the list has none, and by no ! pattern; a bare or trailing-slash name covers the directory's files); a refused (empty) or failed publish leaves the last successful deployment in place; and workspace.changed(paths) is false exactly when the deployable files have the same paths, bytes and executable bits as the last successful deployment, and true when there is none, anything differs, a different path list is asked, or the deployed baseline no longer matches its manifest. A deployment never reads bytes from outside the workspace and refuses rather than truncates: a symlink anywhere the walk enters (from each positive pattern's literal directory, or the whole tree), a deployable file that is not a regular file, a deployable file over 16 MiB, more than 16 MiB in total, or more than 1000 deployable files fails the publish, leaves the last deployment in place, and makes workspace.changed() true (unknown).",
    authority: `packages/ci/WORKSPACE.md § changed: "compares deployable bytes with the host-selected successful deployment baseline. It returns true when that comparison is unavailable." src/paths.ts: "A leading \`!\` excludes." src/directory-deployment.ts: "Failed staging cannot replace the previous successful deployment"; "A different query is unknown". Bare and trailing-slash directory names: the same decision as source.changed (Decision by Eric Clemmons (GitHub ericclemmons), 2026-12-05), applied to the shared path syntax. Integrity: \"never deploy bytes from outside the workspace; refuse rather than truncate or follow a link\" (Decision by Eric Clemmons (GitHub ericclemmons), 2026-12-06). directory-deployment.test.ts.`,
    limits: "One hazard per location (dist/ or src/). Symlinks point outside the workspace; a symlinked deployment directory and the 10,000-entry walk limit are not generated. Planning is not driven.",
  },
  owns: ["src/directory-deployment.ts#directoryDeployment", "src/paths.ts#pathPrefixes", "src/paths.ts#pathFilter"],
  timeout: 300_000,
  histories: {
    arbitrary: deployHistory,
    runs: 60, fixedSeeds: [20261205],
    states: ["published", "refused empty", "failed publish", "unchanged after a deploy", "final unchanged", "exclusion", "directory name", "corrupt baseline",
      "hazard link", "hazard fifo", "hazard big", "hazard heavy", "hazard many", "unsafe refused", "hazard ignored", "cleared",
      ...TAMPERS.map(t => `tampered ${t}`)],
    constructed: [
      { name: "an excluded secret", enters: ["published", "exclusion", "final unchanged"], build: () => H(3, [{ edits: BUILD, publish: "yes" }]) },
      { name: "a bare directory", enters: ["published", "directory name", "final unchanged"], build: () => H(1, [{ edits: BUILD, publish: "yes" }]) },
      { name: "a trailing-slash directory", enters: ["published", "directory name", "final unchanged"], build: () => H(2, [{ edits: BUILD, publish: "yes" }]) },
      { name: "an excluded directory", enters: ["published", "exclusion", "directory name", "final unchanged"], build: () => H(8, [{ edits: BUILD, publish: "yes" }]) },
      { name: "a rebuild with the same bytes", enters: ["published", "unchanged after a deploy", "final unchanged"],
        build: () => H(0, [{ edits: BUILD, publish: "yes" }, { edits: [write(0)], publish: "no" }]) },
      { name: "only the copyright year changed", enters: ["published"],
        build: () => H(0, [{ edits: BUILD, publish: "yes" }, { edits: [write(0, 1)], publish: "no" }]) },
      { name: "only the executable bit changed", enters: ["published"],
        build: () => H(0, [{ edits: BUILD, publish: "yes" }, { edits: [write(2, 0, true)], publish: "no" }]) },
      { name: "a change outside the deployable files", enters: ["published", "unchanged after a deploy", "final unchanged"],
        build: () => H(0, [{ edits: BUILD, publish: "yes" }, { edits: [write(6, 2)], publish: "no" }]) },
      { name: "a failed publish keeps the last deploy", enters: ["published", "failed publish"],
        build: () => H(0, [{ edits: BUILD, publish: "yes" }, { edits: [write(0, 2)], publish: "fails" }]) },
      { name: "nothing deployable", enters: ["refused empty"], build: () => H(0, [{ edits: [write(6)], publish: "yes" }]) },
      ...TAMPERS.map(t => ({ name: t === "file" ? "a tampered baseline" : `a tampered baseline: ${t}`, enters: ["published", "corrupt baseline", `tampered ${t}`],
        build: () => H(0, [{ edits: BUILD, publish: "yes" }], { corrupt: t }) })),
      { name: "a pattern that starts with a wildcard", enters: ["published", "final unchanged"], build: () => H(9, [{ edits: BUILD, publish: "yes" }]) },
      { name: "a symlink to a secret outside the workspace", enters: ["published", "failed publish", "hazard link", "unsafe refused"], build: () => planted(0, "link", "dist") },
      { name: "a symlink the walk never enters", enters: ["published", "hazard link", "hazard ignored"], build: () => planted(0, "link", "src") },
      { name: "an excluded symlink the walk still meets", enters: ["published", "failed publish", "hazard link", "unsafe refused", "exclusion"], build: () => planted(7, "link", "src") },
      { name: "a deployable named pipe", enters: ["published", "failed publish", "hazard fifo", "unsafe refused"], build: () => planted(0, "fifo", "dist") },
      { name: "a named pipe outside the deployable files", enters: ["published", "hazard fifo", "hazard ignored"], build: () => planted(0, "fifo", "src") },
      { name: "a deployable file over 16 MiB", enters: ["published", "failed publish", "hazard big", "unsafe refused"], build: () => planted(0, "big", "dist") },
      { name: "a file over 16 MiB outside the deployable files", enters: ["published", "hazard big", "hazard ignored"], build: () => planted(0, "big", "src") },
      { name: "18 MiB across two deployable files", enters: ["published", "failed publish", "hazard heavy", "unsafe refused"], build: () => planted(0, "heavy", "dist") },
      { name: "1001 deployable files", enters: ["published", "failed publish", "hazard many", "unsafe refused"], build: () => planted(0, "many", "dist") },
      { name: "1001 files the patterns skip", enters: ["published", "hazard many", "hazard ignored"], build: () => planted(5, "many", "dist") },
      { name: "a removed symlink deploys again", enters: ["published", "failed publish", "hazard link", "cleared"],
        build: () => H(0, [{ edits: BUILD, publish: "yes" }, { edits: [], publish: "yes", hazard: hazard("link") }, { edits: [write(0, 2)], publish: "yes", hazard: "clear" }]) },
      { name: "a different query", enters: ["published"], build: () => H(0, [{ edits: BUILD, publish: "yes" }], { query: "other" }) },
    ],
  },
  model: h => owed(h),
  reached: (h, _trace, expected) => states(h, expected as Owed),
  driver,
  check: (_h, trace: ReadonlyArray<Observation>, expected) => {
    const e = expected as Owed, seen = (c: string) => trace.find(o => o.checkpoint === c)?.value
    return differs("steps", LAW, seen("steps"), e.steps) ?? differs("query", LAW, seen("query"), e.query) ??
      differs("deployed", LAW, seen("deployed"), e.deployed) ?? pass
  },
  calibrations: [
    { name: "deploys the excluded secret", law: LAW, history: { constructed: "an excluded secret" },
      corrupt: trace => trace.map(o => o.checkpoint === "deployed" ? { ...o, value: { ...(o.value as object), "dist/.env": "dist/.env:0" } } : o) },
    { name: "deploys through a symlink", law: LAW, history: { constructed: "a symlink to a secret outside the workspace" },
      corrupt: trace => trace.map(o => o.checkpoint === "steps" ? { ...o, value: (o.value as Array<{ publish: string }>).map(st => ({ ...st, publish: "published" })) } : o) },
    { name: "skips a copyright-year change", law: LAW, history: { constructed: "only the copyright year changed" },
      corrupt: trace => trace.map(o => o.checkpoint === "query" ? { ...o, value: false } : o) },
  ],
})
