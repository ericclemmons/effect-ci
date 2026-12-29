import { existsSync, readFileSync } from "node:fs"
import { isAbsolute, join, relative, resolve } from "node:path"
import { stripVTControlCharacters } from "node:util"
import { toolCache } from "./input-evidence-match.ts"
import type { Why } from "./internal.ts"

/** The parts of a `vp run --dry-run --json` run plan (version 1, Vite+ 1.8) that the log uses. */
interface RunPlanStep {
  readonly plan?: RunPlan["plan"]
  readonly program?: string
  readonly cache?: {
    readonly status: "hit" | "changed" | "unknown" | "noBaseline" | "error" | "disabled"
    readonly baseline?: {
      readonly durationMs: number
      readonly fingerprint?: { readonly env?: ReadonlyArray<string>; readonly inputs?: Readonly<Record<string, { readonly type: string; readonly entries?: ReadonlyArray<string> }>> }
      readonly outputs?: ReadonlyArray<string> | "notDownloaded"
    }
    readonly changes?: ReadonlyArray<
      | { readonly kind: "program" | "args" | "cwd" }
      | { readonly kind: "config"; readonly setting: string }
      | { readonly kind: "env"; readonly name: string; readonly change: string }
      | { readonly kind: "file"; readonly path: string; readonly change: string }
    >
    readonly changesPartial?: true
    readonly message?: string
  }
}

interface RunPlan {
  readonly version: number
  readonly workspaceRoot?: string
  readonly plan: Readonly<Record<string, { readonly steps: ReadonlyArray<RunPlanStep> }>>
}

/**
 * Parses `vp run --dry-run --json`. Some `vp` builds print a banner or warning to stdout
 * before the plan, so anything before the first line that starts with `{` is skipped.
 */
export const parseRunPlan = (body: string): RunPlan => {
  const start = body.startsWith("{") ? 0 : body.indexOf("\n{") + 1
  let plan: RunPlan
  try {
    plan = JSON.parse(body.slice(start)) as RunPlan
  } catch (error) {
    throw new Error(`Expected a JSON run plan from \`vp run --dry-run --json\`, got: ${JSON.stringify(body.slice(0, 200))}`,
      { cause: error })
  }
  if (plan?.version !== 1 || typeof plan.plan !== "object" || plan.plan === null) {
    throw new Error("Expected a version 1 Vite+ run plan from `vp run --dry-run --json`")
  }
  return plan
}

export interface CacheLogLine {
  readonly level: "Info" | "Debug"
  readonly message: string
}

type Change = NonNullable<NonNullable<RunPlanStep["cache"]>["changes"]>[number]

// Diff-style markers: + added, - removed, ± changed.
const marker = (change: string) => change === "added" ? "+" : change === "removed" ? "-" : "±"

const describeChange = (change: Change): string => {
  switch (change.kind) {
    case "file": return `${marker(change.change)} ${change.path}`
    case "env": return `${marker(change.change)} env ${change.name}`
    case "config": return `± config ${change.setting}`
    default: return `± ${change.kind}`
  }
}

const describeStatus = (cache: RunPlanStep["cache"]): string => {
  switch (cache?.status) {
    case undefined: return ": not a cached command"
    case "hit": return `: cached${cache.baseline ? ` (${cache.baseline.durationMs}ms saved)` : ""}`
    case "changed": return " changes:"
    case "unknown": return " changes, before an earlier step writes files:"
    case "noBaseline": return ": no cached run yet"
    case "disabled": return ": caching off"
    case "error": return `: cache error: ${cache.message ?? "unreadable"}`
  }
}

const ansi = "(?:\\u001b\\[[0-9;]*m)*"
const replayed = new RegExp(`${ansi}◉${ansi} ${ansi}cache hit, replaying${ansi}`, "g")

/** Vite+ marks a replayed command `◉ cache hit, replaying`; Effect CI prints `⚡ cached`. */
export const presentCacheHits = (text: string): string => text.replace(replayed, "⚡ cached")

/** What a run plan would run: every command, and the tasks among them that could be reused (`echo` and the like aren't tasks). */
export const plannedTasks = (body: string): { readonly commands: number; readonly tasks: number } => {
  const all = (tasks: RunPlan["plan"]): ReadonlyArray<RunPlanStep> => Object.values(tasks).flatMap(({ steps }) => steps)
    .flatMap(step => step.plan ? all(step.plan) : [step])
  const steps = all(parseRunPlan(body).plan)
  return { commands: steps.length, tasks: steps.filter(step => step.cache).length }
}

/**
 * How many of these tasks Vite+ says it replayed, in this run's own words: a task can start a `vp run` itself, whose words are
 * in the output too. A run of several commands ends with its count, a run of one starts with that command and its mark.
 */
export const reusedTasks = (text: string, { commands, tasks }: ReturnType<typeof plannedTasks>): number => {
  const lines = stripVTControlCharacters(text).split("\n").map(line => line.trim()).filter(Boolean)
  const said = commands === 1 ? +/ ◉ cache hit, replaying$/.test(lines.find(line => /^(?:~\/[^$]*)?\$ /.test(line)) ?? "")
    : Number(/^vp run: (\d+)\/\d+ cache hit\b/.exec(lines.at(-1) ?? "")?.[1] ?? 0)
  return Math.min(tasks, said)
}

/**
 * Turns a Vite+ run plan into log lines: each step's cache status and every change at Info,
 * and, from a `-vv` plan, the inputs and outputs of the cached run at Debug.
 */
export const cacheLog = (body: string): CacheLogLine[] => {
  const plan = parseRunPlan(body)
  const lines: CacheLogLine[] = []
  const visit = (tasks: RunPlan["plan"], prefix: string) => {
    for (const [id, task] of Object.entries(tasks)) {
      task.steps.forEach((step, index) => {
        const label = `${prefix}${id}${task.steps.length === 1 ? "" : ` step ${index + 1}`}`
        if (step.plan) return visit(step.plan, `${label} › `)
        const cache = step.cache
        lines.push({ level: "Info", message: `vite+ ${label}${describeStatus(cache)}` })
        for (const change of cache?.changes ?? []) lines.push({ level: "Info", message: `  ${describeChange(change)}` })
        if (cache?.changesPartial) lines.push({ level: "Info", message: "  and maybe more" })
        for (const name of cache?.baseline?.fingerprint?.env ?? []) lines.push({ level: "Debug", message: `  input env ${name}` })
        for (const [path, input] of Object.entries(cache?.baseline?.fingerprint?.inputs ?? {})) {
          lines.push({ level: "Debug", message: `  input ${path}${input.type === "file" ? "" : ` (${input.type})`}` })
        }
        const outputs = cache?.baseline?.outputs
        if (outputs === "notDownloaded") lines.push({ level: "Debug", message: "  outputs not downloaded" })
        else for (const path of outputs ?? []) lines.push({ level: "Debug", message: `  output ${path}` })
      })
    }
  }
  visit(plan.plan, "")
  return lines
}

/** Why Vite+ runs a task of this plan again, from the changes it found itself. Undefined when it names none. */
export const planWhy = (body: string, root: string): Why | undefined => {
  const plan = parseRunPlan(body)
  const steps = (tasks: RunPlan["plan"]): ReadonlyArray<RunPlanStep> =>
    Object.values(tasks).flatMap(task => task.steps.flatMap(step => step.plan ? steps(step.plan) : [step]))
  const missed = steps(plan.plan).map(({ cache }) => cache).find(cache => cache?.changes?.length)
  const changes = missed?.changes ?? []
  const files = changes.flatMap(change => change.kind === "file" ? [relative(root, resolve(plan.workspaceRoot ?? root, change.path))] : [])
  // It may stop at the first changes it finds, so then their number isn't all of them.
  if (files.length) return { reason: "inputs-changed", files: files.slice(0, 3), ...(missed?.changesPartial ? {} : { fileCount: files.length }) }
  const [change] = changes
  return change && { reason: "setting-changed", name: change.kind === "env" ? change.name : change.kind === "config" ? `Vite+'s ${change.setting}` : change.kind === "file" ? change.path : `its ${change.kind}` }
}

/**
 * Cache hits whose run read no project file. fspy can miss every read of some native tools,
 * such as TypeScript 7.0's `tsc` on macOS (voidzero-dev/vite-task#587). Such a hit would replay
 * a stale result forever, so it must not be trusted. Needs a `-vv` plan.
 */
export const untracedHits = (body: string): string[] => {
  const plan = parseRunPlan(body)
  const labels: string[] = []
  const visit = (tasks: RunPlan["plan"], prefix: string) => {
    for (const [id, task] of Object.entries(tasks)) {
      task.steps.forEach((step, index) => {
        const label = `${prefix}${id}${task.steps.length === 1 ? "" : ` step ${index + 1}`}`
        if (step.plan) return visit(step.plan, `${label} › `)
        if (step.cache?.status !== "hit") return
        const paths = Object.keys(step.cache.baseline?.fingerprint?.inputs ?? {})
        if (!paths.some(path => path !== "." && path !== "node_modules" && !path.startsWith("node_modules/"))) {
          labels.push(label)
        }
      })
    }
  }
  visit(plan.plan, "")
  return labels
}

/**
 * The package.json script that `command` runs, such as `lint` for `pnpm lint` or `npm run lint`,
 * when the script exists in `cwd`. Arguments or anything else make it an ordinary command.
 */
export const packageScript = (cwd: string, command: string): string | undefined => {
  const [, runner, script] = /^(npm run|npm|pnpm run|pnpm|yarn run|yarn|bun run) ([\w:.-]+)$/.exec(command.trim()) ?? []
  if (!script || !existsSync(join(cwd, "package.json"))) return undefined
  // Without `run`, npm only runs its script shortcuts, and every manager runs its own commands first.
  if (runner === "npm" && !["test", "start", "stop", "restart"].includes(script)) return undefined
  if (!runner?.endsWith(" run") && ["install", "add", "remove", "update", "publish", "pack", "link", "exec"].includes(script))
    return undefined
  const { scripts } = JSON.parse(readFileSync(join(cwd, "package.json"), "utf8")) as { scripts?: Record<string, string> }
  return typeof scripts?.[script] === "string" ? script : undefined
}

// A `vp run` or `vpr` that may use Vite+'s task cache: not `--no-cache`, up to the next command.
const cachedRun = /(?:^|[\s/"'`;&|(])(?:vp["']?\s+run|vpr)\b(?![^;&|\n]*--no-cache)/

const vitePlusVersion = (cwd: string, script: string): string | undefined => {
  // A vp started by path (relative to the command's directory) names its own package; otherwise the project's Vite+.
  const byPath = /(\S*\/vite-plus)\/bin\/vp\b/.exec(script.replaceAll(/["']/g, ""))?.[1]
  for (const manifest of [...(byPath ? [resolve(cwd, byPath, "package.json")] : []), join(cwd, "node_modules/vite-plus/package.json")]) {
    try {
      return (JSON.parse(readFileSync(manifest, "utf8")) as { version?: string }).version
    } catch {
      // Not there: try the next one.
    }
  }
  return undefined
}

/**
 * Why `command` can't run traced, known before it runs: Vite+ 1.9 and earlier can't start a cached
 * task inside a traced command on macOS or Linux (voidzero-dev/vite-task#1045), so a command that
 * runs `vp run` or `vpr` with the cache, itself or through the package script it runs, fails
 * under the tracer whenever the task misses. Undefined when nothing says so.
 */
export const knownUntraceable = (cwd: string, command: string): string | undefined => {
  // Up to 3 levels of package scripts: the one the command runs, and the ones that one runs.
  const expand = (text: string, depth: number): string => {
    const script = depth < 3 ? packageScript(cwd, text) : undefined
    if (!script) return text
    const { scripts } = JSON.parse(readFileSync(join(cwd, "package.json"), "utf8")) as { scripts: Record<string, string> }
    return `${text}\n${expand(scripts[script]!, depth + 1)}`
  }
  const text = expand(command, 0)
  if (!cachedRun.test(text)) return undefined
  const version = vitePlusVersion(cwd, text)
  const [major = 0, minor = 0] = (version ?? "0.0").split(".").map(Number)
  if (major > 1 || (major === 1 && minor >= 10)) return undefined
  return `Vite+ ${version ?? "(version unknown)"} can't start a cached task inside a traced command`
}
/**
 * What the cached run of a plan read, by path from `root`: files (and missing-file probes) and listed
 * folders. Supersede predicts a running task's reads from it (supersede.ts). Undefined without a
 * cached run to read from, which counts as changed.
 */
export const planInputs = (body: string, root: string): { files: Record<string, true>; dirs: Record<string, true> } | undefined => {
  const plan = parseRunPlan(body)
  const files: Record<string, true> = {}, dirs: Record<string, true> = {}
  let baseline = false
  const visit = (tasks: RunPlan["plan"]) => {
    for (const task of Object.values(tasks)) for (const step of task.steps) {
      if (step.plan) { visit(step.plan); continue }
      const inputs = step.cache?.baseline?.fingerprint?.inputs
      if (!inputs) continue
      baseline = true
      for (const [path, input] of Object.entries(inputs)) {
        const from = relative(root, resolve(plan.workspaceRoot ?? root, path))
        if (from.startsWith("..") || isAbsolute(from)) continue
        if (input.type === "dir") dirs[from === "" ? "" : from] = true
        else files[from] = true
      }
    }
  }
  visit(plan.plan)
  return baseline ? { files, dirs } : undefined
}

/**
 * What the tasks of a run that just passed read, wrote and used, from the plan Vite+ makes right after it. A string
 * says why that isn't known: Vite+ doesn't cache one of them, saw one read nothing, or something changed since.
 */
export const planTrace = (body: string, root: string): string | Record<"reads" | "readDirs" | "writes" | "env", ReadonlyArray<string>> => {
  const plan = parseRunPlan(body), base = plan.workspaceRoot ?? root
  const reads: Array<string> = [], readDirs: Array<string> = [], writes: Array<string> = [], env: Array<string> = []
  const visit = (tasks: RunPlan["plan"]): string | undefined => {
    for (const [id, task] of Object.entries(tasks)) for (const step of task.steps) {
      if (step.plan) {
        const why = visit(step.plan)
        if (why !== undefined) return why
        continue
      }
      const { cache } = step, baseline = cache?.baseline, inputs = baseline?.fingerprint?.inputs
      if (!cache || !inputs || !step.program || baseline?.outputs === "notDownloaded") return `Vite+ doesn't cache ${id}`
      // "unknown": an earlier task writes files it reads. It lists what changed all the same.
      if ((cache.status !== "hit" && cache.status !== "unknown") || cache.changes?.length || cache.changesPartial) return `what ${id} read changed since`
      reads.push(resolve(base, step.program))
      for (const [path, { entries }] of Object.entries(inputs)) (entries ? readDirs : reads).push(resolve(base, path))
      for (const path of baseline.outputs ?? []) writes.push(resolve(base, path))
      env.push(...baseline.fingerprint?.env ?? [])
    }
    return undefined
  }
  const [blind] = untracedHits(body)
  return blind ? `Vite+ saw ${blind} read no project file` : visit(plan.plan) ?? { reads, readDirs, writes, env }
}

/** A path that is no input or output of a run: Vite+'s cache, or a tool's own that the run wrote. */
export const vitePlusOwn = (path: string, wrote: ReadonlySet<string>): boolean => /\/node_modules\/\.vite\/task-cache(\/|$)/.test(path) ||
  (wrote.has(path) && toolCache(path))

/**
 * What a tool generates in a dot folder of node_modules, such as `.prisma/client` or `.tmp/app.tsbuildinfo`: an
 * output like any other, not an install, which would write packages too.
 */
export const generatedFile = (path: string): boolean =>
  /\/node_modules\/\.(?!pnpm\/|bin\/)[^/]+\/[^/]/.test(path) && !toolCache(path)

/** A name pattern such as "MY_*" in a config's text. Those for `VITE_` and `CLOUDFLARE_` are in every step's key. */
export const envPattern = (text: string): string | undefined =>
  [...text.matchAll(/["'`]!?(\w*\*[\w*]*)["'`]/g)].map(match => match[1]!).find(name => !/^(VITE|CLOUDFLARE)_/.test(name))

// `vpr <task>` or `vp run [--cache] <task>`, and nothing else.
const aliasCommand = /^(?:vpr|vp\s+run(?:\s+--cache)?)\s+([\w:.@/-]+)$/

/**
 * The Vite+ tasks a package script only starts, in order: `vpr lint:source`, or several joined by
 * `&&`. Effect CI runs those tasks itself, cached and traced, instead of the script that nests them
 * (Vite+ 1.9 and earlier can't trace a cached task started inside another). Undefined for anything else.
 */
export const aliasTasks = (cwd: string, script: string): ReadonlyArray<string> | undefined => {
  const { scripts } = JSON.parse(readFileSync(join(cwd, "package.json"), "utf8")) as { scripts?: Record<string, string> }
  const body = scripts?.[script]
  if (typeof body !== "string") return undefined
  // Each part must be exactly one task start: any other operator or word makes it an ordinary script.
  const tasks: Array<string> = []
  for (const part of body.split("&&")) {
    const task = aliasCommand.exec(part.trim())?.[1]
    if (!task || task === script) return undefined
    tasks.push(task)
  }
  return tasks.length ? tasks : undefined
}

/** What `command`, or the package script it runs, says when it does nothing but start cached Vite+ tasks. */
export const onlyTasks = (cwd: string, command: string): string | undefined => {
  const script = packageScript(cwd, command)
  const body = script ? (JSON.parse(readFileSync(join(cwd, "package.json"), "utf8")) as { scripts: Record<string, string> }).scripts[script]! : command
  return body.split("&&").every(part => /^(?:vpr|vp\s+run)(?:\s+[\w:.@/#-]+)+$/.test(part.trim()) && !part.includes("--no-cache")) ? body : undefined
}

/**
 * Why a command that nests a cached Vite+ task runs uncached, in one line, with what to do.
 * Undefined when it can be traced.
 */
export const nestedTaskReason = (cwd: string, command: string): string | undefined => {
  const known = knownUntraceable(cwd, command)
  if (!known) return undefined
  const script = packageScript(cwd, command)
  const body = script ? (JSON.parse(readFileSync(join(cwd, "package.json"), "utf8")) as { scripts: Record<string, string> }).scripts[script]! : command
  const task = /(?:vpr|vp["']?\s+run(?:\s+--cache)?)\s+([\w:.@/-]+)/.exec(body)?.[1]
  const version = /^Vite\+ (\S+)/.exec(known)?.[1] ?? "(version unknown)"
  return `its script starts a cached Vite+ task inside another command, which Vite+ ${version} can't trace (1.10 can)` +
    (task ? `; call the task directly, as \`vpr ${task}\`` : "")
}
