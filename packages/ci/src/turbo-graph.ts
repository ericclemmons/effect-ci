/**
 * A Turborepo project without a ci.ts: Turborepo's own plan is ours, and one `turbo run` does the work. It owns the graph,
 * the order and the cache; here its answers are only read: `--dry=json` for the plan, `--summarize` for what each task did.
 */

/** JSON with comments and trailing commas, as turbo.json may be. */
const jsonWithComments = (text: string): unknown =>
  JSON.parse(text.replace(/("(?:\\.|[^"\\])*")|\/\/[^\n]*|\/\*[^]*?\*\//g, (_, string?: string) => string ?? " ")
    .replace(/("(?:\\.|[^"\\])*")|,(?=\s*[}\]])/g, (_, string?: string) => string ?? ""))

/** The names Turborepo runs, each with what it is asked for: `check` of the script `turbo run lint test` is `lint test`. */
export type TurboGoals = Readonly<Record<string, ReadonlyArray<string>>>

/**
 * A name in turbo.json runs through Turborepo, unless a root script of that name does something else than `turbo run`: then
 * the script wins. In a project of one package (`single`) the scripts are the tasks themselves.
 */
export const turboGoals = (config: string, scripts: Readonly<Record<string, string>>, single: boolean): TurboGoals => {
  const { tasks = {} } = jsonWithComments(config) as { readonly tasks?: Readonly<Record<string, unknown>> }
  const goals: Record<string, ReadonlyArray<string>> = {}
  for (const name of Object.keys(tasks)) if (!name.includes("#") && (single || !Object.hasOwn(scripts, name))) goals[name] = [name]
  for (const [name, script] of Object.entries(scripts)) {
    if (Object.hasOwn(scripts, `pre${name}`) || Object.hasOwn(scripts, `post${name}`)) continue
    // With an option it is another run than ours: it stays a script.
    const [, run, words] = /^turbo( run)?((?: [\w@/:#.][\w@/:#.-]*)+)$/.exec(script.trim()) ?? []
    const asked = words?.trim().split(" ")
    if (asked && (run || asked.every(task => Object.hasOwn(tasks, task)))) goals[name] = asked
  }
  return goals
}
export interface TurboManifest { readonly scripts?: Readonly<Record<string, string>>; readonly workspaces?: unknown; readonly dependencies?: object; readonly devDependencies?: object }
/** The names Turborepo runs in the project of `manifest`: none unless it names `turbo`. `config` is its turbo.json, `pnpm` its pnpm-workspace.yaml. */
export const turboProject = (manifest: TurboManifest, config: string | undefined, pnpm: string | undefined): TurboGoals =>
  config === undefined || !Object.hasOwn({ ...manifest.dependencies, ...manifest.devDependencies }, "turbo") ? {}
    : turboGoals(config, manifest.scripts ?? {}, !manifest.workspaces && !/^packages:/m.test(pnpm ?? ""))

export interface TurboTask {
  readonly id: string
  readonly command: string
  /** Of its package, from the project's root. */
  readonly directory: string
  readonly dependencies: ReadonlyArray<string>
  /** `cache: false` in turbo.json. */
  readonly always: boolean
}

/** Any version may say more: only what we use has to be there. */
const field = <T>(task: Readonly<Record<string, unknown>>, name: string, is: (value: unknown) => value is T): T => {
  const value = task[name]
  if (!is(value)) throw new Error(`This version of Turborepo doesn't say a task's "${name}" in its plan`)
  return value
}
const isText = (value: unknown): value is string => typeof value === "string"
const isList = (value: unknown): value is ReadonlyArray<string> => Array.isArray(value) && value.every(isText)

/** The tasks of `turbo run --dry=json`. A package without that script has nothing to run: what waits for it waits for what it needs. */
export const readTurboPlan = (text: string): ReadonlyArray<TurboTask> => {
  const { tasks } = JSON.parse(text.slice(text.indexOf("{"))) as { readonly tasks?: ReadonlyArray<Readonly<Record<string, unknown>>> }
  if (!Array.isArray(tasks)) throw new Error("This version of Turborepo doesn't say its tasks in its plan")
  const all = new Map(tasks.map(task => [field(task, "taskId", isText), {
    command: field(task, "command", isText), dependencies: field(task, "dependencies", isList),
    directory: isText(task.directory) ? task.directory : "",
    always: (task.resolvedTaskDefinition as { readonly cache?: unknown } | undefined)?.cache === false,
  }]))
  const runs = (id: string) => { const command = all.get(id)?.command; return command !== undefined && command !== "" && command !== "<NONEXISTENT>" }
  const needs = (id: string, seen = new Set<string>()): ReadonlyArray<string> => all.get(id)!.dependencies.flatMap(other => {
    if (seen.has(other) || !all.has(other)) return []
    seen.add(other)
    return runs(other) ? [other] : needs(other, seen)
  })
  return [...all].filter(([id]) => runs(id)).map(([id, task]) => ({ ...task, id, dependencies: needs(id) }))
}

/** What a task did, in Turborepo's own words. */
export interface TurboRan { readonly start: number; readonly end: number; readonly exitCode: number; readonly reused: boolean }

/** The tasks that ended in a run's summary (`.turbo/runs/<id>.json`). One it stopped, or never started, isn't there. */
export const readTurboSummary = (text: string): ReadonlyMap<string, TurboRan> => {
  const { tasks } = JSON.parse(text) as { readonly tasks: ReadonlyArray<{ readonly taskId: string; readonly cache?: { readonly status?: string }; readonly execution?: { readonly startTime: number; readonly endTime: number; readonly exitCode?: number | null; readonly error?: string } }> }
  return new Map(tasks.flatMap(({ taskId, cache, execution }): ReadonlyArray<[string, TurboRan]> => !execution?.endTime ? [] : [[taskId, {
    start: execution.startTime, end: execution.endTime, exitCode: execution.exitCode ?? (execution.error ? 1 : 0), reused: cache?.status === "HIT",
  }]]))
}

/** Its lines by task, as they come: `core:build: cache miss, executing 1a2b` is the start of `core#build`. */
export const turboLines = (ids: ReadonlyArray<string>, on: { readonly started: (id: string) => void; readonly line: (id: string, text: string) => void }) => {
  const labels = new Map(ids.map(id => [id.replace("#", ":"), id])), begun = new Set<string>(), other: Array<string> = []
  let partial = ""
  const line = (text: string) => {
    // eslint-disable-next-line no-control-regex
    const [, label, rest] = /^(?:\x1b\[[0-9;]*m)*(\S+): ?(?:\x1b\[[0-9;]*m)*(.*)$/s.exec(text) ?? [], id = labels.get(label ?? "")
    if (id === undefined) { if (text.trim()) other.push(text); return }
    const [, how] = begun.has(id) ? [] : /^cache (hit|miss|bypass)\b/.exec(rest!) ?? []
    begun.add(id)
    if (how && how !== "hit") on.started(id)
    if (!how) on.line(id, rest!)
  }
  return {
    text: (chunk: string) => { const lines = (partial + chunk).split(/\r?\n/); partial = lines.pop()!; lines.forEach(line) },
    /** What it said that is no task's. */
    rest: () => { if (partial) line(partial); partial = ""; return other.join("\n") },
  }
}

const quoted = (text: string) => /^[\w@/:#.-]+$/.test(text) ? text : `'${text.replaceAll("'", "'\\''")}'`
/** A failed task stops only what needs it, as with any other steps. Versions without this option stop everything. */
export const turboGoesOn = " --continue=dependencies-successful"
export const turboCommand = (names: ReadonlyArray<string>) => `turbo run ${names.map(quoted).join(" ")}`
export const turboRunFlags = " --summarize --log-order=stream --log-prefix=task"
