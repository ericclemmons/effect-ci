import { execFileSync } from "node:child_process"
import { existsSync, readFileSync, statSync } from "node:fs"
import { resolve } from "node:path"
import { callsName } from "@effect-ci/ci/internal"
import { nothingMore } from "@effect-ci/ci/supersede"
import { projectNodeHome } from "@effect-ci/ci/project-node"
import { machineKeyPath, toolFiles, type RawTrace } from "@effect-ci/ci/trace"
import { parseRunPlan } from "@effect-ci/ci/vite-plus"

/**
 * Vite+'s results, shared by every check of a repository that runs in the same image: one agent's task replays what another's stored.
 * Vite+ compares the command, the system and all it read in the project, but not which Node.js ran it: that is in the address (`cacheVariables`). Only its own tools count, on all they read (`unsharedTask`): a task that may ship something runs each time.
 */
export interface SharedTasks {
  /** Where Vite+ asks for them, before the version of Node.js. */
  readonly url: string
  /** Runs `command` in the check's folder once nothing else needs its Container, and lets it store there. Nobody waits for it but the end of the Container. */
  readonly fill: (command: string) => void
}
/** A command that only starts Vite+ tasks, and its folder in the checkout. */
export interface TaskCommand { readonly command: string; readonly cwd: string }

const quoted = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`
/** Sets what Vite+ reads, in the shell a command starts in. */
export const cacheVariables = (url: string, mode: "read" | "read-write"): string =>
  `export VP_REMOTE_CACHE=${mode} VP_REMOTE_CACHE_URL=${quoted(url)}/"$(PATH="${projectNodeHome}/current/bin:$PATH" node --version)"; `
/**
 * After a pass: runs the tasks of `commands` again, outside the trace, where Vite+ stores the results it doesn't have. It stores nothing inside one.
 * First it empties Vitest's cache, which the traced run just filled: in a package without a vite.config.ts of its own, `vp test` counts
 * what is in there as an input, and no new machine has it.
 */
export const fillCommand = (url: string, commands: ReadonlyArray<TaskCommand>): string => cacheVariables(url, "read-write") + commands.map(({ command, cwd }) =>
  `(cd ${quoted(cwd)} && rm -rf "$(git rev-parse --show-toplevel)/node_modules/.vitest-cache" && PATH="$PWD/node_modules/.bin:$PATH" && ${command})`).join(" && ")

/** Where the CLI lists the `TaskCommand`s of a check, one JSON text a line. */
export const taskCommandsPath = ".effect-ci/cache/vite-plus-commands"

/**
 * Why a check's Vite+ results count for no other run. Vite+ doesn't see that a task asked Git or read a file outside the
 * project; the host's trace does.
 */
export const unsharedWhy = (root: string, trace: RawTrace): string | undefined => {
  if (trace.docker) return "it runs Docker"
  const asked = Object.keys(trace.answers ?? {}).find(question => question !== nothingMore && question !== "its top folder")
  if (asked) return `it asks Git for ${asked}`
  // The second is the host's own: where the CLI reports what passed.
  const git = [...trace.reads, ...trace.readDirs].find(path => path.startsWith(`${root}/.git/`) && ![`${root}/.git/info/exclude`, `${root}/.git/effect-ci-host-evidence.jsonl`].includes(path))
  if (git) return `it reads ${git.slice(root.length + 1)}`
  const own = toolFiles(new Set(trace.writes))
  // A tool's temporary files are gone by now. One that is still there, and not empty as a lock is, may be what a later command reads, or something it shipped.
  const left = trace.writes.find(path => path.startsWith("/") && !path.startsWith(`${root}/`) && !/^\/(dev|proc|sys)\//.test(path) && !own(path)
    // Vitest's own, a random one on each machine, and pnpm's note of the lockfiles it looked at.
    && !path.endsWith("/.local/share/vitest/.vitest-secret-token") && !path.endsWith("/pnpm/lockfile-verified.jsonl")
    // Our CLI's: when each call ran, and this machine's key.
    && path !== process.env[callsName] && path !== machineKeyPath() && existsSync(path) && statSync(path).isFile() && statSync(path).size > 0)
  return left && `it leaves ${left} outside the project`
}

/** Vite+'s own tools, as its plan names them: they lint, check, test, build and pack, and ship nothing. */
const ownTool = ({ program = "", args = [] }: Step): boolean => program.endsWith("/.bin/vp") ? args[0] === "check"
  : program.endsWith("/node") && /\/node_modules\/(?:oxlint\/bin\/oxlint|oxfmt\/bin\/oxfmt|vitest\/vitest\.mjs|vite-plus\/dist\/pack-bin\.js|@voidzero-dev\/vite-plus-core\/dist\/vite\/bin\/vite\.js)$/
    .test(args.find(arg => !arg.startsWith("--disable-warning=")) ?? "")
interface Step { readonly program?: string; readonly args?: ReadonlyArray<string> }
type Task = { readonly package: string; readonly name: string; readonly steps: ReadonlyArray<Step> }
/** Prints which of these tasks, as [folder, task] pairs, list their own inputs or outputs. Vite+'s plan doesn't say, so this reads the config as Vite+ does. */
const ownLists = `const { loadUserConfig } = await import("vite-plus/config"), own = []
for (const [cwd, name] of JSON.parse(process.argv[1])) {
  const cache = (await loadUserConfig({ cwd, fields: ["run"] }))?.config.run?.tasks?.[name]?.cache
  for (const list of ["input", "output"]) if (cache?.[list]) own.push([name, list])
}
console.log("\\n" + JSON.stringify(own))
process.exit()`
const printed = (command: string, args: ReadonlyArray<string>, cwd: string) => execFileSync(command, args, { cwd, encoding: "utf8", maxBuffer: 1e9 })
/**
 * Why the tasks `command` starts can't be shared. One starts a program that isn't one of those: it may ship, and nothing in a trace tells
 * a deploy from a test. Or one lists its own inputs: Vite+ compares only those, so it would replay a pass when another file it reads changed.
 * Or its own outputs: a replay brings back only those, and a later deploy would lack the rest.
 */
const unsharedTask = (tasks: TaskCommand): string | undefined => {
  for (const part of tasks.command.split("&&")) {
    const { plan, workspaceRoot } = parseRunPlan(printed("/bin/sh", ["-c", `PATH="$PWD/node_modules/.bin:$PATH" ${part.trim().replace(/^(?:vpr|vp\s+run)/, "vp run --dry-run --json")}`], tasks.cwd))
    const planned = Object.entries(plan as unknown as Readonly<Record<string, Task>>)
    for (const [task, { steps }] of planned) for (const step of steps)
      if (!ownTool(step)) return `${task} runs ${[step.program?.split("/").at(-1), ...step.args ?? []].join(" ").slice(0, 80)}, not one of Vite+'s own tools`
    const asked = JSON.stringify(planned.map(([, task]) => [resolve(workspaceRoot!, task.package), task.name]))
    const [own] = JSON.parse(printed("node", ["--input-type=module", "-e", ownLists, asked], tasks.cwd).trim().split("\n").at(-1)!) as ReadonlyArray<readonly [task: string, list: "input" | "output"]>
    if (own) return `${own[0]} has its own \`cache.${own[1]}\`, and may ${own[1] === "input" ? "read" : "write"} more than it lists`
  }
  return undefined
}

/** For a check's summary: the commands whose results may be kept, or why none may. */
export const sharedTasksOf = (root: string, trace: RawTrace): { readonly commands: ReadonlyArray<TaskCommand> } | { readonly no: string } | undefined => {
  if (!existsSync(`${root}/${taskCommandsPath}`)) return undefined
  try {
    const commands = readFileSync(`${root}/${taskCommandsPath}`, "utf8").trim().split("\n").map(line => JSON.parse(line) as TaskCommand)
    const why = unsharedWhy(root, trace) ?? commands.reduce<string | undefined>((found, command) => found ?? unsharedTask(command), undefined)
    return why ? { no: why } : { commands }
  } catch (error) {
    // What the check read counts all the same.
    return { no: `Vite+'s plan can't be read (${String(error).split("\n")[0]!.slice(0, 200)})` }
  }
}
