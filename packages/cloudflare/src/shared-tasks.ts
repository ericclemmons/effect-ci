import { existsSync, readFileSync, statSync } from "node:fs"
import { nothingMore } from "@effect-ci/ci/supersede"
import { toolFiles, type RawTrace } from "@effect-ci/ci/trace"

/**
 * Vite+'s results of a check, kept for the check's next run. A check replays only what its latest earlier run left:
 * one result per task, the newest. After A, B and back to A's files, A's result is gone, so a task that ships runs again.
 */
export interface SharedTasks {
  /** Variables for a check that may replay the results `from` holds. */
  readonly replay: (from: string) => Promise<Readonly<Record<string, string>>>
  /** After a pass: stores the results of `commands`, each run by `execute` outside the trace, over those `from` holds.
   * Vite+ stores nothing inside a trace. Nobody waits for it but the end of the Container. `record` gets their name. */
  readonly fill: (fill: { readonly from: string | undefined; readonly commands: ReadonlyArray<TaskCommand>
    readonly execute: (command: string) => Promise<{ readonly exitCode: number }>; readonly record: (tasks: string) => Promise<void> }) => void
}
/** A command that only starts Vite+ tasks, and its folder in the checkout. */
export interface TaskCommand { readonly command: string; readonly cwd: string }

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

/** For a check's summary: the commands whose results may be kept, or why none may. */
export const sharedTasksOf = (root: string, trace: RawTrace): { readonly commands: ReadonlyArray<TaskCommand> } | { readonly no: string } | undefined => {
  if (!existsSync(`${root}/${taskCommandsPath}`)) return undefined
  const why = unsharedWhy(root, trace)
  return why ? { no: why } : { commands: readFileSync(`${root}/${taskCommandsPath}`, "utf8").trim().split("\n").map(line => JSON.parse(line) as TaskCommand) }
}
