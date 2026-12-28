import { execFileSync } from "node:child_process"
import { existsSync, readFileSync, statSync } from "node:fs"
import { nothingMore } from "@effect-ci/ci/supersede"
import { projectNodeHome } from "@effect-ci/ci/project-node"
import { toolFiles, type RawTrace } from "@effect-ci/ci/trace"

/**
 * Vite+'s results, shared by every check of a repository that runs in the same image: one agent's task replays what another's stored.
 * Vite+ compares the command, the system and all it read in the project, but not which Node.js ran it: that is in the address (`cacheVariables`). Only its own tools count (`otherProgram`): a task that may ship something runs each time.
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
  const git = [...trace.reads, ...trace.readDirs].find(path => path.startsWith(`${root}/.git/`) && path !== `${root}/.git/info/exclude`)
  if (git) return `it reads ${git.slice(root.length + 1)}`
  const own = toolFiles(new Set(trace.writes))
  // A tool's temporary files are gone by now. One that is still there, and not empty as a lock is, may be what a later command reads, or something it shipped.
  const left = trace.writes.find(path => path.startsWith("/") && !path.startsWith(`${root}/`) && !/^\/(dev|proc|sys)\//.test(path) && !own(path)
    // Vitest's own, a random one on each machine.
    && !path.endsWith("/.local/share/vitest/.vitest-secret-token") && existsSync(path) && statSync(path).isFile() && statSync(path).size > 0)
  return left && `it leaves ${left} outside the project`
}

/** Vite+'s own tools, as its plan names them: they lint, check, test, build and pack, and ship nothing. */
const ownTool = ({ program = "", args = [] }: Step): boolean => program.endsWith("/.bin/vp") ? args[0] === "check"
  : program.endsWith("/node") && /\/node_modules\/(?:oxlint\/bin\/oxlint|oxfmt\/bin\/oxfmt|vitest\/vitest\.mjs|vite-plus\/dist\/pack-bin\.js|@voidzero-dev\/vite-plus-core\/dist\/vite\/bin\/vite\.js)$/
    .test(args.find(arg => !arg.startsWith("--disable-warning=")) ?? "")
interface Step { readonly program?: string; readonly args?: ReadonlyArray<string> }
/** The first program that `command`'s tasks start and that isn't one of those: it may ship, and nothing in a trace tells a deploy from a test. */
const otherProgram = (tasks: TaskCommand): string | undefined => {
  for (const part of tasks.command.split("&&")) {
    const plan = JSON.parse(execFileSync("/bin/sh", ["-c", `PATH="$PWD/node_modules/.bin:$PATH" ${part.trim().replace(/^(?:vpr|vp\s+run)/, "vp run --dry-run --json")}`], { cwd: tasks.cwd, encoding: "utf8", maxBuffer: 1e9 })) as
      { readonly plan: Readonly<Record<string, { readonly steps: ReadonlyArray<Step> }>> }
    for (const [task, { steps }] of Object.entries(plan.plan)) for (const step of steps)
      if (!ownTool(step)) return `${task} runs ${[step.program?.split("/").at(-1), ...step.args ?? []].join(" ").slice(0, 80)}, not one of Vite+'s own tools`
  }
  return undefined
}

/** For a check's summary: the commands whose results may be kept, or why none may. */
export const sharedTasksOf = (root: string, trace: RawTrace): { readonly commands: ReadonlyArray<TaskCommand> } | { readonly no: string } | undefined => {
  if (!existsSync(`${root}/${taskCommandsPath}`)) return undefined
  const commands = readFileSync(`${root}/${taskCommandsPath}`, "utf8").trim().split("\n").map(line => JSON.parse(line) as TaskCommand)
  const why = unsharedWhy(root, trace) ?? commands.reduce<string | undefined>((found, command) => found ?? otherProgram(command), undefined)
  return why ? { no: why } : { commands }
}
