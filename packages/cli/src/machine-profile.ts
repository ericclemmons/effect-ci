/** What a run's commands run on, for people: `Node.js 24.20.0 · Debian 13 x64 · 4 CPUs · 4 GB`. Only shown: nothing is decided from it. */
import * as CIInternal from "@effect-ci/ci/internal"
import { execFile } from "node:child_process"
import { readFileSync } from "node:fs"
import { arch, availableParallelism, platform, release, totalmem } from "node:os"

/** The Node.js a command started in `cwd` finds, which may not be the one this CLI runs on. Undefined: it finds none. */
export const nodeIn = (cwd: string): Promise<string | undefined> => new Promise(resolve => {
  const env = CIInternal.onHost() ? { ...process.env, ...CIInternal.stepEnvironment(process.env) } : process.env
  execFile("node", ["--version"], { cwd, env, timeout: 5000 }, (error, stdout) => resolve(error ? undefined : /^v(\d+\.\d+\.\d+\S*)\s*$/.exec(stdout)?.[1]))
})

const system = (): string => {
  if (platform() === "darwin") return "macOS"
  try {
    const os = readFileSync("/etc/os-release", "utf8"), of = (name: string) => new RegExp(`^${name}="?([^"\\n]+)"?$`, "m").exec(os)?.[1]
    return [of("NAME")?.replace(/ GNU\/Linux$/, ""), of("VERSION_ID")].filter(Boolean).join(" ") || "Linux"
  } catch { return `${platform()} ${release()}` }
}

export const machineProfile = async (cwd: string): Promise<string> => {
  const node = await nodeIn(cwd), cpus = availableParallelism()
  return [node ? `Node.js ${node}` : "no Node.js", `${system()} ${arch()}`, `${cpus} CPU${cpus === 1 ? "" : "s"}`, `${Math.round(totalmem() / 2 ** 30)} GB`].join(" · ")
}
