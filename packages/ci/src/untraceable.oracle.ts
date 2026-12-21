/**
 * This oracle owns what a local run does with a command that can't run traced:
 * a command that starts effect-ci or a cached Vite+ task and breaks under the
 * tracer. It checks how often each `effect-ci run` executes the command, in
 * which mode, whether the run passes, and whether it says why it didn't cache.
 *
 * ```ts
 * effect-ci run            // → vp run --cache lint with Vite+ 1.8: known before it runs, once untraced, "not cached (untraceable)"
 * effect-ci run            // → tool hides a cached Vite+ task and fails under the tracer: the failure stands, "not cached (untraceable)", remembered
 * effect-ci run            // → tool runs once, untraced, "not cached (untraceable)"
 * (upgrade tool or the tracer)
 * effect-ci run            // → tool is traced again: a fresh check
 * ```
 *
 * Why not retry at once? The traced attempt already ran the command, with
 * whatever it did (a publish, a deploy). Running it again in the same run would
 * do it twice. The plausible implementation retries untraced and reports
 * success; the right one keeps the attempt's result and learns for next time.
 * And why key by the program and the tracer? Untraceability belongs to a
 * program version under a tracer version: an upgrade of either can fix it, so
 * it earns a fresh check.
 *
 * For every sequence of local runs, with commands that set variables before
 * their program or start it by path, edits to the file the command reads,
 * upgrades of the program the command starts (one version breaks under the
 * tracer, another doesn't), upgrades of the tracer, a changed keyed variable,
 * and --force, the command
 * executes exactly once in each run that doesn't replay its step. It runs
 * untraced, and the run says `not cached (untraceable)`, exactly when an
 * earlier run found this command untraceable with the same resolved program
 * (its path and binary hash) and the same tracer (its binary hash); a forced run
 * honors that too. Otherwise it runs traced; when the trace breaks, that
 * attempt's result stands (the run fails), the run says `not cached
 * (untraceable)`, and the command is remembered as untraceable under that
 * program and tracer. A run that executed the command untraced never records
 * its step, so a step replays only from a traced pass.
 *
 * The model keeps the untraceable (program, tracer) pairs and the input of the
 * step's last traced pass. The driver runs real workflows through
 * `CI.runPromise` with the real tracer, behind a wrapper script per tracer
 * version, and a program on PATH whose text is its version; the program logs
 * each execution outside the checkout, with whether it ran traced.
 *
 * Limits: a program is resolved from the command's first word (after variable
 * assignments) on PATH; a shell builtin or a program found only at run time is
 * keyed by its name. A program's version is its file's hash, so a program
 * whose launcher stays the same while what it loads changes keeps its record.
 * An upgrade of a traceable program does not invalidate its step's record,
 * since a program outside the checkout is not an input (whole-step law). The
 * tracer refusing to start inside another trace (nothing ran) is not generated.
 */
import { differs, oracleProperty, pass, type Observation } from "@tanstack/oracles"
import * as Effect from "effect/Effect"
import * as Logger from "effect/Logger"
import * as fc from "fast-check"
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type * as CI from "./index.ts"
import type * as Internal from "./internal.ts"
import type * as Trace from "./trace.ts"

const LAW = "an untraceable command executes once per run, untraced only when known for its program and tracer"

// ---------------------------------------------------------------------------
// Histories: local runs of one workflow whose step `nested` runs `tool in.txt`.

interface Run {
  /**
   * Which command the step runs: `tool in.txt`, which hides a cached Vite+ task; `vp run --cache lint`;
   * `vpr lint`; `npm run check`, whose script is `vp run --cache lint`; `vp run --no-cache lint`; or
   * `vendor/vite-plus/bin/vp run --cache lint`, a Vite+ started by path; `TOOL_MODE=1 tool in.txt`, which
   * sets a variable before the program; `bin/tool in.txt`, the same tool in the checkout, started by path;
   * `npm run l1` and `npm run m1`, whose cached `vp run` is 3 and 4 package scripts deep.
   */
  readonly kind: Kind
  /**
   * The Vite+ the command starts: 0 is 1.8.0 (can't start a cached task inside a trace), 1 is 1.10.0.
   * For `path`, the vendored Vite+; the project's node_modules then holds the other version.
   */
  readonly vp: 0 | 1
  /** in.txt, which tool and vp read. */
  readonly input: 0 | 1
  /** Which version of tool is on PATH: 0 and 1 break under the tracer, 2 doesn't. */
  readonly tool: 0 | 1 | 2
  /** Which tracer, upgraded in place: the same binary behind a wrapper whose text differs. */
  readonly tracer: 0 | 1
  readonly force: boolean
  /** The platform the run reports: Vite+ 1.9 and earlier breaks under the tracer on both. */
  readonly platform: "darwin" | "linux"
  /** CLOUDFLARE_ACCOUNT_ID, a keyed variable: part of the step's key, not of a program's untraceability. */
  readonly account: 0 | 1
}
interface UntraceableHistory { readonly runs: ReadonlyArray<Run> }
type Kind = "tool" | "vp" | "vpr" | "script" | "nocache" | "path" | "declared" | "prefixed" | "local" | "deep3" | "deep4"
const commands: Record<Kind, string> = {
  tool: "tool in.txt",
  vp: "vp run --cache lint",
  vpr: "vpr lint",
  script: "npm run check",
  nocache: "vp run --no-cache lint",
  path: "vendor/vite-plus/bin/vp run --cache lint",
  declared: "tool in.txt, with { trace: false }",
  prefixed: "TOOL_MODE=1 tool in.txt",
  local: "bin/tool in.txt",
  deep3: "npm run l1",
  deep4: "npm run m1",
}
/**
 * Runs a program that may break under the tracer without showing it, found only after it breaks
 * once: the tool, or a cached `vp run` deeper than the 3 package scripts detection reads.
 */
const hidden = (kind: Kind) => kind === "tool" || kind === "prefixed" || kind === "local" || kind === "deep4"
/** The tool on PATH is the program it starts: its file is hashed for the program's identity. */
const startsTool = (kind: Kind) => kind === "tool" || kind === "prefixed"
/** Starts a cached Vite+ task in a way the command or its package script shows. */
const visiblyCached = (kind: Kind) => !hidden(kind) && kind !== "nocache" && kind !== "declared"

const run: fc.Arbitrary<Run> = fc.record<Run>({
  kind: fc.constantFrom<Kind>("tool", "tool", "vp", "vpr", "script", "nocache", "path", "declared", "prefixed", "local", "deep3", "deep4"),
  vp: fc.constantFrom<0 | 1>(0, 0, 1),
  input: fc.constantFrom<0 | 1>(0, 0, 1),
  tool: fc.constantFrom<0 | 1 | 2>(0, 0, 0, 1, 2),
  tracer: fc.constantFrom<0 | 1>(0, 0, 0, 1),
  force: fc.constantFrom(false, false, false, true),
  platform: fc.constantFrom<"darwin" | "linux">("darwin", "darwin", "linux"),
  account: fc.constantFrom<0 | 1>(0, 0, 1),
})
const untraceableHistory: fc.Arbitrary<UntraceableHistory> = fc.record({ runs: fc.array(run, { minLength: 1, maxLength: 5 }) })

// ---------------------------------------------------------------------------
// Model: the rule a user relies on.

const breaks = (tool: number) => tool !== 2

interface RunOwed {
  /** Each execution of tool, in order: "traced" or "untraced". */
  readonly executions: ReadonlyArray<string>
  readonly conclusion: "success" | "failure"
  /** Whether the run says `not cached (untraceable)`. */
  readonly untraceable: boolean
  readonly status: string
  /** How often effect-ci read the PATH tool's file to hash it: only after it changed since its last hash. */
  readonly hashed: number
}
interface Owed { readonly runs: ReadonlyArray<RunOwed>; readonly modes: ReadonlyArray<"replayed" | "known" | "detected" | "found" | "traced"> }

const owed = (h: UntraceableHistory): Owed => {
  // Untraceability belongs to the command, its program and the tracer, never to keyed variables.
  const known = new Set<string>()
  // Each command is its own step body, so each keeps its own record, keyed also by the keyed
  // variables. The tool in the checkout is one of its step's inputs, and so is a vp started by path:
  // it reads its own package.json, in the checkout (the other kinds read node_modules, where the
  // lockfile stands in, and there is none).
  const recorded: Record<string, string> = {}
  // The driver rewrites the tool only when its version changes; each write is a new size or time.
  let written = -1, version = -1, hashedAt = -1
  const runs: Array<RunOwed> = []
  const modes: Array<Owed["modes"][number]> = []
  for (const r of h.runs) {
    if (r.tool !== version) (version = r.tool, written++)
    const runs0 = runs.length
    const step = `${r.kind} account=${r.account} platform=${r.platform}`
    const input = r.kind === "local" ? `${r.input} tool=${r.tool}` : r.kind === "path" ? `${r.input} vp=${r.vp}` : `${r.input}`
    // A deep script starts npm, the same program whatever the tool; it breaks with Vite+ 1.8.
    const identity = r.kind === "deep4" ? `deep4 ${r.tracer}` : `${r.kind} ${r.tool} ${r.tracer}`
    const breaksNow = r.kind === "deep4" ? r.vp === 0 : breaks(r.tool)
    if (!r.force && recorded[step] === input) {
      runs.push({ executions: [], conclusion: "success", untraceable: false, status: "reused", hashed: 0 })
      modes.push("replayed")
    } else if (r.kind === "declared" || (visiblyCached(r.kind) && r.vp === 0)) {
      // Known from the command and the project's Vite+, before it runs: one untraced execution.
      runs.push({ executions: ["untraced"], conclusion: "success", untraceable: true, status: "complete", hashed: 0 })
      modes.push("detected")
    } else if (!hidden(r.kind)) {
      recorded[step] = input
      runs.push({ executions: ["traced"], conclusion: "success", untraceable: false, status: "complete", hashed: 0 })
      modes.push("traced")
    } else if (known.has(identity)) {
      runs.push({ executions: ["untraced"], conclusion: "success", untraceable: true, status: "complete", hashed: 0 })
      modes.push("known")
    } else if (breaksNow) {
      known.add(identity)
      runs.push({ executions: ["traced"], conclusion: "failure", untraceable: true, status: "failed", hashed: 0 })
      modes.push("found")
    } else {
      recorded[step] = input
      runs.push({ executions: ["traced"], conclusion: "success", untraceable: false, status: "complete", hashed: 0 })
      modes.push("traced")
    }
    // Every command that isn't replayed or declared looks up its program's identity once.
    const hashes = startsTool(r.kind) && modes[runs0] !== "replayed" && written !== hashedAt
    if (hashes) hashedAt = written
    runs[runs0] = { ...runs[runs0]!, hashed: hashes ? 1 : 0 }
  }
  return { runs, modes }
}

const states = (h: UntraceableHistory, e: Owed): Array<string> => {
  const s = new Set<string>()
  h.runs.forEach((r, i) => {
    const mode = e.modes[i]!
    const last = i > 0 ? h.runs[i - 1]! : undefined
    if (mode === "found") s.add("trace breaks and is remembered")
    if (mode === "known") s.add("known untraceable runs once untraced")
    if (mode === "known" && r.force) s.add("forced run honors untraceable")
    if (mode === "found" && last && e.modes.slice(0, i).includes("found") && r.tool !== last.tool && r.tracer === last.tracer) s.add("tool upgrade rechecks")
    if (mode === "found" && last?.kind === r.kind && e.modes[i - 1] === "found" && r.tool !== last.tool && r.kind === "prefixed") s.add("an upgrade of a program started after variables rechecks")
    if (mode === "found" && last?.kind === r.kind && e.modes[i - 1] === "found" && r.tool !== last.tool && r.kind === "local") s.add("an upgrade of a program started by path rechecks")
    if (mode === "known" && last && last.account !== r.account) s.add("a changed keyed variable keeps a command known untraceable")
    if (mode === "known" && last && last.platform !== r.platform) s.add("another reported platform keeps a command known untraceable")
    if (mode === "found" && last && hidden(last.kind) && last.kind !== r.kind && e.modes[i - 1] === "found" && last.tool === r.tool && last.tracer === r.tracer) s.add("another command with the same program is judged apart")
    if (mode === "found" && last && e.modes.slice(0, i).includes("found") && r.tracer !== last.tracer && r.tool === last.tool) s.add("tracer upgrade rechecks")
    if (mode === "traced" && e.modes.slice(0, i).some(m => m === "found" || m === "known")) s.add("upgrade to a traceable tool caches")
    if (mode === "replayed") s.add("replay from a traced pass")
    if (mode !== "replayed" && last && last.kind === r.kind && last.platform !== r.platform && last.input === r.input && last.account === r.account && e.modes[i - 1] === "traced") s.add("another platform's pass is not replayed")
    if (mode === "detected" && !e.modes.slice(0, i).includes("detected")) s.add("known before execution runs once untraced")
    if (mode === "detected" && r.force) s.add("forced run honors detection")
    if (mode === "detected" && r.platform === "linux") s.add("known untraceable on Linux")
    if (mode === "detected" && r.kind === "declared") s.add("declared untraceable runs once untraced")
    if (visiblyCached(r.kind) && mode === "traced" && e.modes.slice(0, i).includes("detected")) s.add("Vite+ upgrade traces again")
    if (mode === "detected" && last && visiblyCached(last.kind) && last.vp === 1) s.add("Vite+ downgrade is known again")
    if (mode === "detected" && r.kind === "vpr") s.add("vpr is known untraceable")
    if (mode === "detected" && r.kind === "script") s.add("a package script's cached vp run is known untraceable")
    if (r.kind === "nocache" && mode === "traced" && r.vp === 0) s.add("vp run --no-cache is traced")
    if (r.kind === "path" && mode === "detected") s.add("a vp by path is judged by its own version")
    if (r.kind === "path" && mode === "traced") s.add("a vp by path at 1.10 is traced")
    if (r.kind === "deep3" && mode === "detected") s.add("a cached vp run 3 scripts deep is known untraceable")
    if (r.kind === "deep4" && mode === "found") s.add("a cached vp run 4 scripts deep is found when it breaks")
    if (startsTool(r.kind) && mode !== "replayed" && e.runs[i]!.hashed === 0) s.add("an unchanged program is not hashed again")
  })
  return [...s]
}

// ---------------------------------------------------------------------------
// Driver: real workflows, the real tracer, a real Git checkout.

const lab = {} as { ci: typeof CI; project: string }

// One step body per command, each with its own source, so each keeps its own record.
const bodies: Record<Kind, () => Generator<any, unknown, any>> = {
  *tool() { return yield* lab.ci.Workspace.local(lab.project).exec("tool in.txt") },
  *vp() { return yield* lab.ci.Workspace.local(lab.project).exec("vp run --cache lint") },
  *vpr() { return yield* lab.ci.Workspace.local(lab.project).exec("vpr lint") },
  *script() { return yield* lab.ci.Workspace.local(lab.project).exec("npm run check") },
  *nocache() { return yield* lab.ci.Workspace.local(lab.project).exec("vp run --no-cache lint") },
  *path() { return yield* lab.ci.Workspace.local(lab.project).exec("vendor/vite-plus/bin/vp run --cache lint") },
  *declared() { return yield* lab.ci.Workspace.local(lab.project).exec("tool in.txt", { trace: false }) },
  *prefixed() { return yield* lab.ci.Workspace.local(lab.project).exec("TOOL_MODE=1 tool in.txt") },
  *local() { return yield* lab.ci.Workspace.local(lab.project).exec("bin/tool in.txt") },
  *deep3() { return yield* lab.ci.Workspace.local(lab.project).exec("npm run l1") },
  *deep4() { return yield* lab.ci.Workspace.local(lab.project).exec("npm run m1") },
}

/**
 * A vp whose cached task can't start inside a trace before Vite+ 1.10, as on macOS and Linux. Its version is
 * its own package's, else the project's.
 */
const vp = (log: string) => `#!/bin/sh
cat in.txt > /dev/null
if [ -n "$EFFECT_CI_TRACED" ]; then echo traced; else echo untraced; fi >> '${log}'
own="$(dirname "$0")/../package.json"
[ -f "$own" ] || own=node_modules/vite-plus/package.json
case " $* " in *" --no-cache "*) ;; *)
  case "$(cat "$own")" in *'"1.8.0"'*) if [ -n "$EFFECT_CI_TRACED" ]; then echo "✗ Failed to spawn process: underlying os error: Invalid argument (os error 22)"; exit 1; fi;; esac;;
esac
echo linted
`

const tool = (version: number, log: string) => `#!/bin/sh
# tool version ${version}
cat "$1" > /dev/null
if [ -n "$EFFECT_CI_TRACED" ]; then echo traced; else echo untraced; fi >> '${log}'
${breaks(version) ? `# It starts a cached Vite+ task, which the command line doesn't show: under a trace it gets partway, then fails.
if [ -n "$EFFECT_CI_TRACED" ]; then echo partial; echo "✗ Failed to spawn process: underlying os error: Invalid argument (os error 22)"; exit 1; fi` : ""}
echo done
`

const driver = async (h: UntraceableHistory, observe: (checkpoint: string, value: unknown) => void) => {
  const root = mkdtempSync(join(tmpdir(), "oracle-untraceable-"))
  const project = join(root, "project"), log = join(root, "log"), bin = join(root, "bin")
  const trace = await import("./trace.ts") as typeof Trace
  const savedPath = process.env.PATH
  const savedPlatform = process.platform
  const savedAccount = process.env.CLOUDFLARE_ACCOUNT_ID
  let written: number | undefined
  // Counts effect-ci's reads of the PATH tool's file, the cost the hash shortcut saves.
  const readFile = fs.readFileSync
  let hashed = 0
  fs.readFileSync = function (this: unknown, path: fs.PathOrFileDescriptor, ...rest: Array<any>) {
    if (typeof path === "string" && path === toolFile) hashed++
    return Reflect.apply(readFile, this, [path, ...rest])
  } as typeof fs.readFileSync
  syncBuiltinESMExports()
  let toolFile = ""
  try {
    mkdirSync(project, { recursive: true })
    mkdirSync(bin)
    writeFileSync(log, "")
    writeFileSync(join(project, "in.txt"), "0\n")
    mkdirSync(join(project, ".agents"))
    const workflowFile = join(project, ".agents/ci.ts")
    writeFileSync(workflowFile, `export default "nested"\n`)
    execFileSync("git", ["init", "-q"], { cwd: project })
    // One tracer path, upgraded in place: the same binary behind a wrapper whose text is its version.
    const real = trace.traceBinary()!
    const tracer = join(root, "tracer")
    // Folders named like the programs, earlier on PATH: the shell skips them, and so must the identity.
    const shadow = join(root, "shadow")
    for (const name of ["tool", "vp", "vpr"]) mkdirSync(join(shadow, name), { recursive: true })
    process.env.PATH = `${shadow}:${bin}:${savedPath}`
    const [ci, internal] = await Promise.all([import("./index.ts"), import("./internal.ts") as Promise<typeof Internal>])
    const runs: Array<RunOwed> = []
    for (const r of h.runs) {
      writeFileSync(join(project, "in.txt"), `${r.input}\n`)
      writeFileSync(tracer, `#!/bin/sh\n# tracer version ${r.tracer}\nexec '${real}' "$@"\n`)
      chmodSync(tracer, 0o755)
      mkdirSync(join(project, "bin"), { recursive: true })
      // Rewritten only on an upgrade, so an unchanged program keeps its size and time.
      if (r.tool !== written) for (const path of [join(bin, "tool"), join(project, "bin/tool")]) {
        writeFileSync(path, tool(r.tool, log))
        chmodSync(path, 0o755)
      }
      written = r.tool
      process.env.CLOUDFLARE_ACCOUNT_ID = `account-${r.account}`
      const version = (v: number) => JSON.stringify({ name: "vite-plus", version: v ? "1.10.0" : "1.8.0" })
      for (const [path, text] of [
        [join(bin, "vp"), vp(log)],
        [join(bin, "vpr"), `#!/bin/sh\nexec vp run --cache "$@"\n`],
        [join(project, "vendor/vite-plus/bin/vp"), vp(log)],
      ] as const) {
        mkdirSync(join(path, ".."), { recursive: true })
        writeFileSync(path, text)
        chmodSync(path, 0o755)
      }
      writeFileSync(join(project, "vendor/vite-plus/package.json"), version(r.vp))
      mkdirSync(join(project, "node_modules/vite-plus"), { recursive: true })
      writeFileSync(join(project, "node_modules/vite-plus/package.json"), version(r.kind === "path" ? 1 - r.vp : r.vp))
      writeFileSync(join(project, "package.json"), JSON.stringify({ name: "p", private: true, scripts: {
        check: "vp run --cache lint",
        l1: "npm run l2", l2: "npm run l3", l3: "vp run --cache lint",
        m1: "npm run m2", m2: "npm run m3", m3: "npm run m4", m4: "vp run --cache lint",
      } }))
      toolFile = realpathSync(join(bin, "tool"))
      Object.assign(lab, { ci, project })
      const nested = ci.step("nested", bodies[r.kind])
      const messages: Array<string> = []
      const effect = ci.workflow("nested", function* () {
        yield* nested
      }).effect.pipe(
        Effect.provideService(internal.TraceBinary, () => tracer),
        Effect.provideService(internal.StepCacheRoot, () => project),
        Effect.provideService(internal.WorkflowModule, () => workflowFile),
        Effect.provide(Logger.layer([Logger.make(options => {
          const parts = Array.isArray(options.message) ? options.message : [options.message]
          messages.push(parts.map(String).join(" "))
        })])),
      )
      // Each run reports its platform. The project's tools are fakes, so only effect-ci reads it.
      Object.defineProperty(process, "platform", { value: r.platform, configurable: true })
      const before = readFileSync(log, "utf8").split("\n").filter(Boolean).length
      hashed = 0
      const statuses: Record<string, string> = {}
      let conclusion: RunOwed["conclusion"] = "success"
      try {
        await ci.runPromise(ci.workflow("nested", effect), {
          output: "silent",
          ...(r.force ? { force: true } : {}),
          onEvent: event => {
            if (event.type === "step.status") statuses[event.stepId] = event.status
          },
        })
      } catch {
        conclusion = "failure"
      }
      runs.push({
        executions: readFileSync(log, "utf8").split("\n").filter(Boolean).slice(before),
        conclusion,
        untraceable: messages.some(message => message.includes("not cached (untraceable)")),
        status: statuses.nested ?? "missing",
        hashed,
      })
    }
    observe("runs", runs)
  } finally {
    fs.readFileSync = readFile
    syncBuiltinESMExports()
    Object.defineProperty(process, "platform", { value: savedPlatform, configurable: true })
    process.env.PATH = savedPath
    if (savedAccount === undefined) delete process.env.CLOUDFLARE_ACCOUNT_ID
    else process.env.CLOUDFLARE_ACCOUNT_ID = savedAccount
    rmSync(root, { recursive: true, force: true })
  }
}

const R = (o: Partial<Run> = {}): Run => ({ kind: "tool", vp: 0, input: 0, tool: 0, tracer: 0, force: false, platform: "darwin", account: 0, ...o })
const H = (...runs: ReadonlyArray<Partial<Run>>): UntraceableHistory => ({ runs: runs.map(R) })

const at = (index: number, change: (r: RunOwed) => RunOwed) => (trace: ReadonlyArray<Observation>) => trace.map(o => o.checkpoint === "runs"
  ? { ...o, value: (o.value as Array<RunOwed>).map((r, i) => i === index ? change(r) : r) } : o)

oracleProperty({
  id: "step-replay/untraceable",
  law: {
    statement: "For every sequence of local runs (a command the workflow runs with `{ trace: false }`; a command that visibly starts a cached Vite+ task, `vp run` or `vpr` without --no-cache, itself or through the package script it runs, with the project's Vite+ at 1.9 or earlier or at 1.10 or later; a command that starts such a task without showing it; a command that sets variables before its program or starts it by path; edits to the file the command reads; upgrades of the program the command starts, one version breaking under the tracer and another not; upgrades of the tracer; a changed CLOUDFLARE_*/VITE_*/NODE_ENV variable; --force), the command executes exactly once in each run that doesn't replay its step. On macOS and Linux, a command that visibly starts a cached Vite+ task with Vite+ 1.9 or earlier (for a vp started by path, relative to the command's directory, that package's version; otherwise the project's) is known untraceable before it runs, and so is a command the workflow runs with `{ trace: false }`, on every run: it runs untraced, never fails because of the tracer, the run says `not cached (untraceable)`, and its step never records; with Vite+ 1.10 or later it is traced. Any other command runs untraced, and the run says `not cached (untraceable)`, exactly when an earlier run found this command untraceable with the same resolved program (path and binary hash) and the same tracer (binary hash); a forced run honors that too. Otherwise it runs traced; when the trace breaks, that attempt's result stands and is never retried in the same run, the run says `not cached (untraceable)`, and the command is remembered as untraceable under that program and tracer. A run that executed the command untraced never records its step. Detection reads up to 3 levels of package scripts: the one the command runs and the ones that one runs; a cached Vite+ task deeper than that is found only after it breaks once. Within one process, a program's file is read for its hash only when its size or modification time changed since it was last hashed.",
    authority: "Decision by Eric Clemmons (GitHub ericclemmons), 2026-12-17, via the effect-ci Manager: \"detect known untraceability before execution and run once untraced. If tracing fails partway, preserve that attempt's result; never retry automatically. Show `not cached (untraceable)`. Key the record by resolved program and version or binary hash, and tracer identity/version, so either upgrade triggers a fresh tracing check. Calibrate exactly one execution per run and upgrade rechecking.\" Same day: \"since nested effect-ci and Vite+ cached-task cases are known untraceable, add pre-execution detection for them so the first run does not fail … If reliable detection isn't possible for a case, prove it with a runnable probe and report it as a limit.\" Probe: an effect-ci started inside a traced command traces and replays (it runs its own commands uncached), so it is not untraceable; a cold cached `vp run` under the tracer fails with os error 22 with Vite+ 1.8.0 on macOS, and on Linux in GitHub Actions (effect-ci#613's 'test and build tutorial' check: `pnpm build` → `pnpm typecheck` → `vp lint`, 2026-12-17). Whole-step law (step-replay.oracle.ts): a step replays only from a pass whose every command was traced. Decisions by Eric Clemmons via the effect-ci Manager, 2026-12-18: \"Script depth: no law change. Make the code match the law's 'up to 3' literally and pin it.\" \"binaryHash memo: … declare a work bound on a driver-counted hash read.\"",
    limits: "Detection reads the command text and the package scripts it runs, up to 3 levels; a program that starts a cached Vite+ task without showing it (a shell script, a Node file) is found only after it breaks once. A Vite+ version that can't be read counts as 1.9 or earlier. A Linux run is the reported platform under the macOS tracer: it observes effect-ci's detection, not Linux's tracer. The program is the command's first word (after variable assignments): the first file of that name on PATH (folders skipped); a builtin or a program not on PATH is keyed by the command alone. Its version is its file's hash, not what that file loads, so a program rewritten with the same size and modification time within one process keeps its record. An upgrade of a traceable program does not invalidate its step's record. The tracer refusing to start inside another trace is not generated. One platform's tracer.",
  },
  owns: ["src/trace.ts#untraceableKey", "src/index.ts#traceRun", "src/vite-plus.ts#knownUntraceable"],
  timeout: 600_000,
  histories: {
    arbitrary: untraceableHistory,
    runs: 10, fixedSeeds: [20261205],
    states: ["trace breaks and is remembered", "known untraceable runs once untraced", "forced run honors untraceable",
      "tool upgrade rechecks", "tracer upgrade rechecks", "upgrade to a traceable tool caches", "replay from a traced pass",
      "known before execution runs once untraced", "forced run honors detection", "Vite+ upgrade traces again", "Vite+ downgrade is known again", "another platform's pass is not replayed",
      "vpr is known untraceable", "a package script's cached vp run is known untraceable", "vp run --no-cache is traced",
      "a vp by path is judged by its own version", "a vp by path at 1.10 is traced", "known untraceable on Linux",
      "declared untraceable runs once untraced", "an upgrade of a program started after variables rechecks",
      "an upgrade of a program started by path rechecks", "a changed keyed variable keeps a command known untraceable",
      "another command with the same program is judged apart", "a cached vp run 3 scripts deep is known untraceable",
      "a cached vp run 4 scripts deep is found when it breaks", "an unchanged program is not hashed again",
      "another reported platform keeps a command known untraceable"],
    constructed: [
      { name: "a broken trace stands, then runs once untraced", enters: ["trace breaks and is remembered", "known untraceable runs once untraced"],
        build: (): UntraceableHistory => H({}, {}) },
      { name: "a forced run stays untraced", enters: ["trace breaks and is remembered", "forced run honors untraceable"],
        build: (): UntraceableHistory => H({}, { force: true }) },
      { name: "a tool upgrade rechecks", enters: ["trace breaks and is remembered", "tool upgrade rechecks"],
        build: (): UntraceableHistory => H({}, { tool: 1 }) },
      { name: "a tracer upgrade rechecks", enters: ["trace breaks and is remembered", "tracer upgrade rechecks"],
        build: (): UntraceableHistory => H({}, { tracer: 1 }) },
      { name: "a known untraceable command never fails its first run", enters: ["known before execution runs once untraced", "forced run honors detection"],
        build: (): UntraceableHistory => H({ kind: "vp" }, { kind: "vp", force: true }) },
      { name: "a Vite+ upgrade traces again, a downgrade is known again", enters: ["known before execution runs once untraced", "Vite+ upgrade traces again", "Vite+ downgrade is known again"],
        build: (): UntraceableHistory => H({ kind: "vp" }, { kind: "vp", vp: 1 }, { kind: "vp", vp: 0, input: 1 }) },
      { name: "every visible form of a cached Vite+ task", enters: ["vpr is known untraceable", "a package script's cached vp run is known untraceable",
        "vp run --no-cache is traced", "a vp by path is judged by its own version", "a vp by path at 1.10 is traced"],
        build: (): UntraceableHistory => H({ kind: "vpr" }, { kind: "script" }, { kind: "nocache" }, { kind: "path" }, { kind: "path", vp: 1 }) },
      { name: "a cached Vite+ task on Linux never fails its first run", enters: ["known before execution runs once untraced", "known untraceable on Linux"],
        build: (): UntraceableHistory => H({ kind: "vp", platform: "linux" }) },
      { name: "a command the workflow runs with trace: false", enters: ["declared untraceable runs once untraced"],
        build: (): UntraceableHistory => H({ kind: "declared" }, { kind: "declared", tool: 2 }) },
      { name: "a changed keyed variable keeps a command known untraceable", enters: ["trace breaks and is remembered", "known untraceable runs once untraced", "a changed keyed variable keeps a command known untraceable"],
        build: (): UntraceableHistory => H({}, { account: 1 }) },
      { name: "an upgrade of a program started after variables or by path rechecks", enters: ["trace breaks and is remembered",
        "an upgrade of a program started after variables rechecks", "an upgrade of a program started by path rechecks"],
        build: (): UntraceableHistory => H({ kind: "prefixed" }, { kind: "prefixed", tool: 1 }, { kind: "local" }, { kind: "local", tool: 1 }) },
      { name: "another command with the same program is judged apart", enters: ["trace breaks and is remembered", "another command with the same program is judged apart"],
        build: (): UntraceableHistory => H({}, { kind: "prefixed" }) },
      // Seed 429804813, path 3:1:4:4: a vp started by path reads its own package.json, a file in the
      // checkout, so a downgrade changes the step's input and it runs, known untraceable.
      { name: "a vp by path downgraded after a traced pass runs once untraced", enters: ["a vp by path at 1.10 is traced", "a vp by path is judged by its own version"],
        build: (): UntraceableHistory => H({ kind: "path", vp: 1 }, { kind: "path", vp: 0 }) },
      // Seed -992987345: the platform keys the step, not the program's untraceability.
      // Seed 2122952478 (effect-ci host, 2026-12-21): a pass on another platform is not replayed.
      { name: "another platform's pass is not replayed", enters: ["another platform's pass is not replayed"],
        build: (): UntraceableHistory => H({ kind: "script", vp: 1, platform: "linux" }, { kind: "script", vp: 1 }) },
      { name: "another reported platform keeps a command known untraceable", enters: ["trace breaks and is remembered", "known untraceable runs once untraced", "another reported platform keeps a command known untraceable"],
        build: (): UntraceableHistory => H({}, { platform: "linux" }) },
      { name: "package scripts are read 3 deep", enters: ["a cached vp run 3 scripts deep is known untraceable", "a cached vp run 4 scripts deep is found when it breaks"],
        build: (): UntraceableHistory => H({ kind: "deep3" }, { kind: "deep4" }) },
      { name: "an unchanged program is hashed once", enters: ["trace breaks and is remembered", "known untraceable runs once untraced", "an unchanged program is not hashed again"],
        build: (): UntraceableHistory => H({}, { input: 1 }, { kind: "prefixed" }, { tool: 1 }) },
      { name: "a fixed tool is traced and replays", enters: ["trace breaks and is remembered", "upgrade to a traceable tool caches", "replay from a traced pass"],
        build: (): UntraceableHistory => H({}, { tool: 2 }, { tool: 2 }) },
    ],
  },
  model: h => owed(h),
  reached: (h, _trace, expected) => states(h, expected as Owed),
  driver,
  check: (_h, trace: ReadonlyArray<Observation>, expected) =>
    differs("runs", LAW, trace.find(o => o.checkpoint === "runs")?.value, (expected as Owed).runs) ?? pass,
  calibrations: [
    { name: "retries untraced in the same run", law: LAW, history: { constructed: "a broken trace stands, then runs once untraced" },
      corrupt: at(0, r => ({ ...r, executions: ["traced", "untraced"], conclusion: "success", status: "complete", hashed: 0 })) },
    { name: "keeps tracing a known untraceable command", law: LAW, history: { constructed: "a broken trace stands, then runs once untraced" },
      corrupt: at(1, r => ({ ...r, executions: ["traced"], conclusion: "failure", status: "failed", hashed: 0 })) },
    { name: "skips the fresh check after a tool upgrade", law: LAW, history: { constructed: "a tool upgrade rechecks" },
      corrupt: at(1, r => ({ ...r, executions: ["untraced"], conclusion: "success", status: "complete", hashed: 0 })) },
    { name: "skips the fresh check after a tracer upgrade", law: LAW, history: { constructed: "a tracer upgrade rechecks" },
      corrupt: at(1, r => ({ ...r, executions: ["untraced"], conclusion: "success", status: "complete", hashed: 0 })) },
    { name: "fails the first run of a known untraceable command", law: LAW, history: { constructed: "a known untraceable command never fails its first run" },
      corrupt: at(0, r => ({ ...r, executions: ["traced"], conclusion: "failure", status: "failed", hashed: 0 })) },
    { name: "keeps detecting after a Vite+ upgrade", law: LAW, history: { constructed: "a Vite+ upgrade traces again, a downgrade is known again" },
      corrupt: at(1, r => ({ ...r, executions: ["untraced"], untraceable: true })) },
    { name: "traces a cached vpr", law: LAW, history: { constructed: "every visible form of a cached Vite+ task" },
      corrupt: at(0, r => ({ ...r, executions: ["traced"], conclusion: "failure", status: "failed", hashed: 0 })) },
    { name: "misses a package script's cached vp run", law: LAW, history: { constructed: "every visible form of a cached Vite+ task" },
      corrupt: at(1, r => ({ ...r, executions: ["traced"], conclusion: "failure", status: "failed", hashed: 0 })) },
    { name: "treats --no-cache as cached", law: LAW, history: { constructed: "every visible form of a cached Vite+ task" },
      corrupt: at(2, r => ({ ...r, executions: ["untraced"], untraceable: true })) },
    { name: "judges a vp by path by the project's Vite+", law: LAW, history: { constructed: "every visible form of a cached Vite+ task" },
      corrupt: at(4, r => ({ ...r, executions: ["untraced"], untraceable: true })) },
    { name: "traces a cached Vite+ task on Linux", law: LAW, history: { constructed: "a cached Vite+ task on Linux never fails its first run" },
      corrupt: at(0, r => ({ ...r, executions: ["traced"], conclusion: "failure", status: "failed", hashed: 0 })) },
    { name: "traces a command declared with trace: false", law: LAW, history: { constructed: "a command the workflow runs with trace: false" },
      corrupt: at(0, r => ({ ...r, executions: ["traced"], conclusion: "failure", status: "failed", hashed: 0 })) },
    { name: "caches a command declared with trace: false", law: LAW, history: { constructed: "a command the workflow runs with trace: false" },
      corrupt: at(1, r => ({ ...r, executions: ["traced"], untraceable: false })) },
    { name: "forgets an untraceable command when a keyed variable changes", law: LAW, history: { constructed: "a changed keyed variable keeps a command known untraceable" },
      corrupt: at(1, r => ({ ...r, executions: ["traced"], conclusion: "failure", status: "failed", hashed: 0 })) },
    { name: "keeps the record across an upgrade of a program started by path", law: LAW, history: { constructed: "an upgrade of a program started after variables or by path rechecks" },
      corrupt: at(3, r => ({ ...r, executions: ["untraced"], conclusion: "success", status: "complete", hashed: 0 })) },
    { name: "judges a command by another command's record", law: LAW, history: { constructed: "another command with the same program is judged apart" },
      corrupt: at(1, r => ({ ...r, executions: ["untraced"], conclusion: "success", status: "complete", hashed: 0 })) },
    { name: "reads 4 package scripts deep", law: LAW, history: { constructed: "package scripts are read 3 deep" },
      corrupt: at(1, r => ({ ...r, executions: ["untraced"], conclusion: "success", status: "complete" })) },
    { name: "reads 2 package scripts deep", law: LAW, history: { constructed: "package scripts are read 3 deep" },
      corrupt: at(0, r => ({ ...r, executions: ["traced"], conclusion: "failure", status: "failed" })) },
    { name: "hashes an unchanged program again", law: LAW, history: { constructed: "an unchanged program is hashed once" },
      corrupt: at(1, r => ({ ...r, hashed: 1 })) },
    { name: "misses an upgraded program's new hash", law: LAW, history: { constructed: "an unchanged program is hashed once" },
      corrupt: at(3, r => ({ ...r, hashed: 0 })) },
    { name: "says nothing about an untraced run", law: LAW, history: { constructed: "a broken trace stands, then runs once untraced" },
      corrupt: at(1, r => ({ ...r, untraceable: false })) },
  ],
})
