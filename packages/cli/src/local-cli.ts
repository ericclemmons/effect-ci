// A global `effect-ci` defers to the project's own installed effect-ci, the way
// Vite+, turbo and eslint do, so a project runs the CLI version it pins.
import { spawnSync } from "node:child_process"
import { existsSync, readFileSync, realpathSync } from "node:fs"
import { createRequire } from "node:module"
import { dirname, join, resolve } from "node:path"
import { cliPackage } from "./version.ts"

/** Set on the deferred-to CLI so it never defers again. */
export const localEnvironment = "EFFECT_CI_LOCAL"
/** `EFFECT_CI_NO_LOCAL=1` (or `--no-local`) keeps the running CLI. */
export const noLocalEnvironment = "EFFECT_CI_NO_LOCAL"

export interface LocalCli {
  readonly root: string
  readonly version: string
  readonly bin: string
}

const real = (path: string) => { try { return realpathSync(path) } catch { return resolve(path) } }

/** The project's effect-ci (resolved from the nearest package.json at or above
 * `cwd`), when it is installed somewhere other than `self`. */
export const localCli = (cwd: string, self: string | undefined = cliPackage()?.root): LocalCli | undefined => {
  let project = resolve(cwd)
  while (!existsSync(join(project, "package.json"))) {
    if (project === dirname(project)) return undefined
    project = dirname(project)
  }
  let manifest: string
  try { manifest = createRequire(join(project, "package.json")).resolve("effect-ci/package.json") }
  catch { return undefined }
  const root = dirname(manifest)
  if (self !== undefined && real(root) === real(self)) return undefined
  const { name, version, bin } = JSON.parse(readFileSync(manifest, "utf8")) as
    { name?: string; version?: string; bin?: string | Record<string, string> }
  const entry = typeof bin === "string" ? bin : bin?.["effect-ci"]
  if (name !== "effect-ci" || !entry || !existsSync(join(root, entry))) return undefined
  return { root: real(root), version: version ?? "unknown", bin: join(root, entry) }
}

const verbose = (args: ReadonlyArray<string>) => args.some(arg => arg === "--verbose" || /^-v+$/.test(arg))

/**
 * Runs the project-local CLI with these arguments and returns its exit code, or
 * returns the arguments this CLI should run (without `--no-local`).
 */
export const deferToLocalCli = (
  args: ReadonlyArray<string> = process.argv.slice(2),
  cwd: string = process.cwd(),
  environment: NodeJS.ProcessEnv = process.env,
): { readonly exitCode: number } | { readonly args: ReadonlyArray<string> } => {
  const own = args.filter(arg => arg !== "--no-local")
  // This CLI was deferred to: never defer again, and let the commands it runs
  // (in other projects, say) defer on their own.
  if (environment[localEnvironment]) {
    delete environment[localEnvironment]
    return { args: own }
  }
  // Opted out, or a command that is only between this CLI and the host: a project's effect-ci may be older than what the
  // host's push told a person to run.
  if (environment[noLocalEnvironment] === "1" || own.length !== args.length || ["setup", "teardown", "approve", "reject"].includes(own[0]!))
    return { args: own }
  const self = cliPackage()
  const local = localCli(cwd, self?.root)
  if (!local) {
    if (verbose(own) && self) process.stderr.write(`effect-ci: using effect-ci ${self.version} at ${real(self.root)}\n`)
    return { args: own }
  }
  if (verbose(own))
    process.stderr.write(`effect-ci: using the project's effect-ci ${local.version} at ${local.root}` +
      `${self ? ` (deferred from effect-ci ${self.version} at ${real(self.root)})` : ""}\n`)
  const child = spawnSync(process.execPath, [local.bin, ...own], {
    cwd, stdio: "inherit", env: { ...environment, [localEnvironment]: "1" },
  })
  if (child.error) throw child.error
  if (child.signal) process.kill(process.pid, child.signal)
  return { exitCode: child.status ?? 1 }
}
