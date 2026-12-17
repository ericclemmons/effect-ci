/**
 * This oracle owns what a local run does with a command that can't run traced:
 * a command that starts effect-ci or a cached Vite+ task and breaks under the
 * tracer. It checks how often each `effect-ci run` executes the command, in
 * which mode, whether the run passes, and whether it says why it didn't cache.
 *
 * ```ts
 * effect-ci run            // → tool fails under the tracer: the failure stands, "not cached (untraceable)", remembered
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
 * For every sequence of local runs, with edits to the file the command reads,
 * upgrades of the program the command starts (one version breaks under the
 * tracer, another doesn't), upgrades of the tracer, and --force, the command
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
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type * as CI from "./index.ts"
import type * as Internal from "./internal.ts"
import type * as Trace from "./trace.ts"

const LAW = "an untraceable command executes once per run, untraced only when known for its program and tracer"

// ---------------------------------------------------------------------------
// Histories: local runs of one workflow whose step `nested` runs `tool in.txt`.

interface Run {
  /** in.txt, which tool reads. */
  readonly input: 0 | 1
  /** Which version of tool is on PATH: 0 and 1 break under the tracer, 2 doesn't. */
  readonly tool: 0 | 1 | 2
  /** Which tracer: the same binary behind a different wrapper is a different tracer. */
  readonly tracer: 0 | 1
  readonly force: boolean
}
interface UntraceableHistory { readonly runs: ReadonlyArray<Run> }

const run: fc.Arbitrary<Run> = fc.record<Run>({
  input: fc.constantFrom<0 | 1>(0, 0, 1),
  tool: fc.constantFrom<0 | 1 | 2>(0, 0, 0, 1, 2),
  tracer: fc.constantFrom<0 | 1>(0, 0, 0, 1),
  force: fc.constantFrom(false, false, false, true),
})
const untraceableHistory: fc.Arbitrary<UntraceableHistory> = fc.record({ runs: fc.array(run, { minLength: 1, maxLength: 4 }) })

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
}
interface Owed { readonly runs: ReadonlyArray<RunOwed>; readonly modes: ReadonlyArray<"replayed" | "known" | "found" | "traced"> }

const owed = (h: UntraceableHistory): Owed => {
  const known = new Set<string>()
  let recorded: number | undefined
  const runs: Array<RunOwed> = []
  const modes: Array<Owed["modes"][number]> = []
  for (const r of h.runs) {
    if (!r.force && recorded === r.input) {
      runs.push({ executions: [], conclusion: "success", untraceable: false, status: "reused" })
      modes.push("replayed")
    } else if (known.has(`${r.tool} ${r.tracer}`)) {
      runs.push({ executions: ["untraced"], conclusion: "success", untraceable: true, status: "complete" })
      modes.push("known")
    } else if (breaks(r.tool)) {
      known.add(`${r.tool} ${r.tracer}`)
      runs.push({ executions: ["traced"], conclusion: "failure", untraceable: true, status: "failed" })
      modes.push("found")
    } else {
      recorded = r.input
      runs.push({ executions: ["traced"], conclusion: "success", untraceable: false, status: "complete" })
      modes.push("traced")
    }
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
    if (mode === "found" && last && e.modes.slice(0, i).includes("found") && r.tracer !== last.tracer && r.tool === last.tool) s.add("tracer upgrade rechecks")
    if (mode === "traced" && e.modes.slice(0, i).some(m => m === "found" || m === "known")) s.add("upgrade to a traceable tool caches")
    if (mode === "replayed") s.add("replay from a traced pass")
  })
  return [...s]
}

// ---------------------------------------------------------------------------
// Driver: real workflows, the real tracer, a real Git checkout.

const lab = {} as { ci: typeof CI; project: string }

function* nestedBody() {
  const workspace = lab.ci.Workspace.local(lab.project)
  return yield* workspace.exec("tool in.txt")
}

const tool = (version: number, log: string) => `#!/bin/sh
# tool version ${version}
cat "$1" > /dev/null
if [ -n "$EFFECT_CI_TRACED" ]; then echo traced; else echo untraced; fi >> '${log}'
${breaks(version) ? `# Like an effect-ci started inside a trace: it notes it, gets partway, then fails.
if [ -n "$EFFECT_CI_TRACE_NESTED" ]; then touch "$EFFECT_CI_TRACE_NESTED"; echo partial; exit 1; fi` : ""}
echo done
`

const driver = async (h: UntraceableHistory, observe: (checkpoint: string, value: unknown) => void) => {
  const root = mkdtempSync(join(tmpdir(), "oracle-untraceable-"))
  const project = join(root, "project"), log = join(root, "log"), bin = join(root, "bin")
  const trace = await import("./trace.ts") as typeof Trace
  const savedPath = process.env.PATH
  try {
    mkdirSync(project, { recursive: true })
    mkdirSync(bin)
    writeFileSync(log, "")
    writeFileSync(join(project, "in.txt"), "0\n")
    mkdirSync(join(project, ".agents"))
    const workflowFile = join(project, ".agents/ci.ts")
    writeFileSync(workflowFile, `export default "nested"\n`)
    execFileSync("git", ["init", "-q"], { cwd: project })
    // Two tracers: the same binary behind two different wrapper scripts.
    const real = trace.traceBinary()!
    const tracers = [0, 1].map(version => {
      const path = join(root, `tracer-${version}`)
      writeFileSync(path, `#!/bin/sh\n# tracer version ${version}\nexec '${real}' "$@"\n`)
      chmodSync(path, 0o755)
      return path
    })
    process.env.PATH = `${bin}:${savedPath}`
    const [ci, internal] = await Promise.all([import("./index.ts"), import("./internal.ts") as Promise<typeof Internal>])
    const runs: Array<RunOwed> = []
    for (const r of h.runs) {
      writeFileSync(join(project, "in.txt"), `${r.input}\n`)
      writeFileSync(join(bin, "tool"), tool(r.tool, log))
      chmodSync(join(bin, "tool"), 0o755)
      Object.assign(lab, { ci, project })
      const nested = ci.step("nested", nestedBody)
      const messages: Array<string> = []
      const effect = ci.workflow("nested", function* () {
        yield* nested
      }).effect.pipe(
        Effect.provideService(internal.TraceBinary, () => tracers[r.tracer]),
        Effect.provideService(internal.StepCacheRoot, () => project),
        Effect.provideService(internal.WorkflowModule, () => workflowFile),
        Effect.provide(Logger.layer([Logger.make(options => {
          const parts = Array.isArray(options.message) ? options.message : [options.message]
          messages.push(parts.map(String).join(" "))
        })])),
      )
      const before = readFileSync(log, "utf8").split("\n").filter(Boolean).length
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
      })
    }
    observe("runs", runs)
  } finally {
    process.env.PATH = savedPath
    rmSync(root, { recursive: true, force: true })
  }
}

const R = (o: Partial<Run> = {}): Run => ({ input: 0, tool: 0, tracer: 0, force: false, ...o })
const H = (...runs: ReadonlyArray<Partial<Run>>): UntraceableHistory => ({ runs: runs.map(R) })

const at = (index: number, change: (r: RunOwed) => RunOwed) => (trace: ReadonlyArray<Observation>) => trace.map(o => o.checkpoint === "runs"
  ? { ...o, value: (o.value as Array<RunOwed>).map((r, i) => i === index ? change(r) : r) } : o)

oracleProperty({
  id: "step-replay/untraceable",
  law: {
    statement: "For every sequence of local runs (edits to the file the command reads, upgrades of the program the command starts, one version breaking under the tracer and another not, upgrades of the tracer, --force), the command executes exactly once in each run that doesn't replay its step. It runs untraced, and the run says `not cached (untraceable)`, exactly when an earlier run found this command untraceable with the same resolved program (path and binary hash) and the same tracer (binary hash); a forced run honors that too. Otherwise it runs traced; when the trace breaks, that attempt's result stands and is never retried in the same run, the run says `not cached (untraceable)`, and the command is remembered as untraceable under that program and tracer. A run that executed the command untraced never records its step.",
    authority: "Decision by Eric Clemmons (GitHub ericclemmons), 2026-12-17, via the effect-ci Manager: \"detect known untraceability before execution and run once untraced. If tracing fails partway, preserve that attempt's result; never retry automatically. Show `not cached (untraceable)`. Key the record by resolved program and version or binary hash, and tracer identity/version, so either upgrade triggers a fresh tracing check. Calibrate exactly one execution per run and upgrade rechecking.\" Whole-step law (step-replay.oracle.ts): a step replays only from a pass whose every command was traced.",
    limits: "The program is the command's first word (after variable assignments) found on PATH; a builtin or a program not on PATH is keyed by name. Its version is its file's hash, not what that file loads. An upgrade of a traceable program does not invalidate its step's record. The tracer refusing to start inside another trace is not generated. One platform's tracer.",
  },
  owns: ["src/trace.ts#untraceableKey", "src/index.ts#traceRun"],
  timeout: 600_000,
  histories: {
    arbitrary: untraceableHistory,
    runs: 10, fixedSeeds: [20261205],
    states: ["trace breaks and is remembered", "known untraceable runs once untraced", "forced run honors untraceable",
      "tool upgrade rechecks", "tracer upgrade rechecks", "upgrade to a traceable tool caches", "replay from a traced pass"],
    constructed: [
      { name: "a broken trace stands, then runs once untraced", enters: ["trace breaks and is remembered", "known untraceable runs once untraced"],
        build: (): UntraceableHistory => H({}, {}) },
      { name: "a forced run stays untraced", enters: ["trace breaks and is remembered", "forced run honors untraceable"],
        build: (): UntraceableHistory => H({}, { force: true }) },
      { name: "a tool upgrade rechecks", enters: ["trace breaks and is remembered", "tool upgrade rechecks"],
        build: (): UntraceableHistory => H({}, { tool: 1 }) },
      { name: "a tracer upgrade rechecks", enters: ["trace breaks and is remembered", "tracer upgrade rechecks"],
        build: (): UntraceableHistory => H({}, { tracer: 1 }) },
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
      corrupt: at(0, r => ({ ...r, executions: ["traced", "untraced"], conclusion: "success", status: "complete" })) },
    { name: "keeps tracing a known untraceable command", law: LAW, history: { constructed: "a broken trace stands, then runs once untraced" },
      corrupt: at(1, r => ({ ...r, executions: ["traced"], conclusion: "failure", status: "failed" })) },
    { name: "skips the fresh check after a tool upgrade", law: LAW, history: { constructed: "a tool upgrade rechecks" },
      corrupt: at(1, r => ({ ...r, executions: ["untraced"], conclusion: "success", status: "complete" })) },
    { name: "skips the fresh check after a tracer upgrade", law: LAW, history: { constructed: "a tracer upgrade rechecks" },
      corrupt: at(1, r => ({ ...r, executions: ["untraced"], conclusion: "success", status: "complete" })) },
    { name: "says nothing about an untraced run", law: LAW, history: { constructed: "a broken trace stands, then runs once untraced" },
      corrupt: at(1, r => ({ ...r, untraceable: false })) },
  ],
})
