import { createHash } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"

/** The parts of a `vp run --dry-run --json` run plan (version 1, Vite+ 1.8) that the log uses. */
interface RunPlanStep {
  readonly plan?: RunPlan["plan"]
  readonly cache?: {
    readonly status: "hit" | "changed" | "unknown" | "noBaseline" | "error" | "disabled"
    readonly baseline?: {
      readonly durationMs: number
      readonly fingerprint?: { readonly env?: ReadonlyArray<string>; readonly inputs?: Readonly<Record<string, { readonly type: string }>> }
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

/** The first line of a config effect-ci writes. A file that starts with it is safe to replace or delete. */
export const synthesizedConfigMarker = "// Generated by effect-ci for one command. Safe to delete."

// Vite+'s lookup order. vite.config.js comes first, so a synthesized one wins over the rest.
const configFiles = ["vite.config.mjs", "vite.config.ts", "vite.config.cjs", "vite.config.mts", "vite.config.cts"]

/** The Vite+ task that runs an ad-hoc command. The same command always gets the same task, on any machine. */
export const commandTaskName = (command: string): string =>
  `effect-ci:${createHash("sha256").update(command).digest("hex").slice(0, 12)}`

/**
 * A `vite.config.js` for `cwd` that declares `command` as the Vite+ task `name` and keeps the
 * project's own config. Changes to `CLOUDFLARE_*`, `NODE_ENV` and `VITE_*` variables miss the
 * cache; every other variable still reaches the command but doesn't change the cache key.
 * Undefined when `cwd` has no package.json or node_modules, or has its own `vite.config.js`,
 * which Vite+ would load instead.
 */
export const synthesizedConfig = (cwd: string, name: string, command: string): string | undefined => {
  // Vite+ keeps its cache in node_modules, so a project without installed dependencies stays as is.
  if (!existsSync(join(cwd, "package.json")) || !existsSync(join(cwd, "node_modules"))) return undefined
  const own = join(cwd, "vite.config.js")
  if (existsSync(own) && !readFileSync(own, "utf8").startsWith(synthesizedConfigMarker)) return undefined
  const task = JSON.stringify({ command, cache: { env: ["CLOUDFLARE_*", "NODE_ENV", "VITE_*"], untrackedEnv: ["*"] } })
  const user = configFiles.find(file => existsSync(join(cwd, file)))
  if (!user) return `${synthesizedConfigMarker}\nexport default { run: { tasks: { ${JSON.stringify(name)}: ${task} } } }\n`
  return `${synthesizedConfigMarker}
import config from ${JSON.stringify(`./${user}`)}
export default async env => {
  const base = (typeof config === "function" ? await config(env) : await config) ?? {}
  return { ...base, run: { ...base.run, tasks: { ...base.run?.tasks, ${JSON.stringify(name)}: ${task} } } }
}
`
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
