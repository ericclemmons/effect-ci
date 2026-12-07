/**
 * This oracle owns which files a snapshot's output manifest lists:
 * `readOutputManifest(patterns, run)` and `parseOutputManifest` in
 * src/output-manifest.ts, the manifest a Cloudflare deployment compares and
 * publishes.
 *
 * ```ts
 * readOutputManifest(["dist/**", "!dist/.env"], run)  // → lists dist/'s files, never dist/.env
 * readOutputManifest(["dist"], run)                   // → lists every file under dist/
 * ```
 *
 * The path list syntax means the same here as in `source.changed()` and
 * `directoryDeployment`: a file is listed when a positive pattern covers it
 * (or the list has none) and no `!` pattern does; a pattern covers a file it
 * matches, or a file under a directory it names (a trailing `/`, or a last
 * segment with no wildcard).
 *
 * For every path list and every project tree, `readOutputManifest` lists
 * exactly the covered files, sorted, each with its executable bit, and
 * `parseOutputManifest` accepts that manifest back.
 *
 * The model decides coverage with Effect's `Glob` plus the directory and
 * exclusion rules. The driver writes a real directory and runs the real
 * inspector program with the local `/usr/bin/python3`, as the container would.
 *
 * Limits: symlinks and the size limits are not generated; a manifest that
 * names a file outside the patterns is not generated.
 */
import { differs, oracleProperty, pass, type Observation } from "@tanstack/oracles"
import * as Glob from "effect/Glob"
import * as fc from "fast-check"
import { execFileSync } from "node:child_process"
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import type * as Manifest from "./output-manifest.ts"

const loadManifest = (): Promise<typeof Manifest> => import("./output-manifest.ts")
const LAW = "list exactly the covered files"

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
const listed = (patterns: ReadonlyArray<string>, path: string) => {
  const positives = patterns.filter(p => !p.startsWith("!")), negatives = patterns.filter(p => p.startsWith("!")).map(p => p.slice(1))
  return (!positives.length || positives.some(p => covers(p, path))) && !negatives.some(p => covers(p, path))
}

const FILES = ["dist/index.html", "dist/.env", "dist/app.js", "dist/private/key.pem", "dist/a/b.css", "assets/logo.svg", "src/main.ts"] as const
const LISTS = [["dist/**"], ["dist"], ["dist/"], ["dist/**", "!dist/.env"], ["dist/**", "!dist/private/"], ["dist/*.html"],
  ["dist/**", "assets"], ["!src"], ["dist", "!dist/private", "!dist/.env"], ["**"]] as const
interface ManifestHistory {
  readonly list: number
  readonly files: ReadonlyArray<{ readonly file: number; readonly executable: boolean }>
}
const manifestHistory = fc.record<ManifestHistory>({
  list: fc.integer({ min: 0, max: LISTS.length - 1 }),
  files: fc.uniqueArray(fc.record({ file: fc.integer({ min: 0, max: FILES.length - 1 }), executable: fc.boolean() }),
    { selector: f => f.file, maxLength: FILES.length }),
})

oracleProperty({
  id: "output-manifest/covered-files",
  law: {
    statement: "For every path list and project tree, readOutputManifest lists exactly the files covered by a positive pattern (or the list has none) and by no ! pattern, where a bare or trailing-slash name covers the directory's files; sorted, with each file's executable bit; and parseOutputManifest accepts that manifest back.",
    authority: `packages/ci/src/paths.ts: "A leading \`!\` excludes." packages/ci/WORKSPACE.md § changed: "compares deployable bytes". Bare and trailing-slash directory names: Decision by Eric Clemmons (GitHub ericclemmons), 2026-12-05, for source.changed, applied to the shared path syntax.`,
    limits: "Symlinks and size limits are not generated. A manifest naming a file outside the patterns is not generated.",
  },
  owns: ["src/output-manifest.ts#readOutputManifest", "src/output-manifest.ts#parseOutputManifest"],
  histories: {
    arbitrary: manifestHistory,
    runs: 80, fixedSeeds: [20261205],
    states: ["some listed", "none listed", "exclusion", "directory name"],
    constructed: [
      { name: "an excluded secret", enters: ["some listed", "exclusion"], build: () => ({ list: 3, files: [{ file: 0, executable: false }, { file: 1, executable: false }] }) },
      { name: "a bare directory", enters: ["some listed", "directory name"], build: () => ({ list: 1, files: [{ file: 0, executable: false }, { file: 4, executable: true }] }) },
      { name: "nothing covered", enters: ["none listed"], build: () => ({ list: 5, files: [{ file: 6, executable: false }] }) },
      { name: "a trailing-slash directory", enters: ["some listed", "directory name"], build: () => ({ list: 2, files: [{ file: 3, executable: false }] }) },
    ],
  },
  model: h => FILES.filter((p, i) => h.files.some(f => f.file === i) && listed(LISTS[h.list]!, p)).sort()
    .map(path => ({ path, executable: h.files.find(f => FILES[f.file] === path)!.executable })),
  reached: (h, _trace, expected) => {
    const e = expected as ReadonlyArray<unknown>, list = LISTS[h.list]!
    return [e.length ? "some listed" : "none listed", ...(list.some(p => p.startsWith("!")) ? ["exclusion"] : []),
      ...(list.some(p => !p.startsWith("!") && !hasWildcard(p.replace(/\/$/, "").split("/").at(-1)!)) ? ["directory name"] : [])]
  },
  driver: async (h, observe) => {
    const root = mkdtempSync(join(tmpdir(), "oracle-manifest-"))
    try {
      for (const f of h.files) {
        const file = join(root, FILES[f.file]!)
        mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, FILES[f.file]!); chmodSync(file, f.executable ? 0o755 : 0o644)
      }
      const module = await loadManifest().catch(() => undefined)
      if (!module) return observe("files", "the module failed to load")
      const run = async (command: string[]) => {
        try { return { stdout: execFileSync("/usr/bin/python3", command.slice(1), { cwd: realRoot(root), encoding: "utf8" }), exitCode: 0 } }
        catch (error) { return { stdout: "", exitCode: (error as { status?: number }).status ?? 1 } }
      }
      try {
        const manifest = await module.readOutputManifest([...LISTS[h.list]!], run)
        observe("files", manifest.files.map(f => ({ path: f.path, executable: f.executable })))
        observe("parses back", (() => { try { module.parseOutputManifest(JSON.stringify(manifest), [...LISTS[h.list]!]); return true } catch (e) { return String(e) } })())
      } catch (error) { observe("files", `throws: ${String((error as Error)?.message ?? error).split("\n")[0]}`) }
    } finally { rmSync(root, { recursive: true, force: true }) }
  },
  check: (_h, trace: ReadonlyArray<Observation>, expected) => {
    const seen = (c: string) => trace.find(o => o.checkpoint === c)?.value
    return differs("files", LAW, seen("files"), expected) ?? differs("parses back", LAW, seen("parses back"), true) ?? pass
  },
  calibrations: [{ name: "lists the excluded secret", law: LAW, history: { constructed: "an excluded secret" },
    corrupt: trace => trace.map(o => o.checkpoint === "files" ? { ...o, value: [...(o.value as object[]), { path: "dist/.env", executable: false }] } : o) }],
})

/** The inspector refuses a root behind a symlink (macOS's /var → /private/var). */
function realRoot(path: string) { return execFileSync("realpath", [path], { encoding: "utf8" }).trim() }
