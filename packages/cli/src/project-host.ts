import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { basename, dirname } from "node:path"
import type { HostProject } from "@effect-ci/app/host-project"

const git = (cwd: string, ...args: ReadonlyArray<string>): string | undefined => {
  try { return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() || undefined }
  catch { return undefined }
}

/** The host a remote's URL names: https://<host>/git/<repo>.git is a host's Git URL (#839). */
export const cloneHost = (remote: string | undefined): string | undefined => {
  if (!remote) return undefined
  try {
    const url = new URL(remote)
    return (url.protocol === "https:" || url.protocol === "http:") && /^\/git\/[A-Za-z0-9][A-Za-z0-9_.-]{0,99}?\.git$/.test(url.pathname)
      ? url.origin : undefined
  } catch { return undefined }
}

/** The host the project at `cwd` is on: its `origin`, or the `cloudflare` remote `ci setup` and `ci push` add. */
export const projectHost = (cwd: string): string | undefined =>
  cloneHost(git(cwd, "config", "--get", "remote.origin.url")) ?? cloneHost(git(cwd, "config", "--get", "remote.cloudflare.url"))

/** The host repository a project pushes to on first use: the project's name. */
export const hostRepoName = (root: string) =>
  (projectName(root) ?? basename(root)).toLowerCase().replace(/[^a-z0-9_.-]+/g, "-").replace(/^[^a-z0-9]+/, "").slice(0, 100) || "project"

/** What the project is called on its host: as its remote says, else its own name. */
export const repositoryName = (cwd: string): string => {
  const remote = ["origin", "cloudflare"].map(name => git(cwd, "config", "--get", `remote.${name}.url`)).find(cloneHost)
  return remote ? basename(new URL(remote).pathname, ".git") : hostRepoName(cwd)
}

/** The project's name: what `origin` calls it, else its folder (the repository's own, not a worktree's). */
export const projectName = (cwd: string): string | undefined => {
  const common = git(cwd, "rev-parse", "--path-format=absolute", "--git-common-dir")
  if (!common) return undefined
  const origin = git(cwd, "config", "--get", "remote.origin.url")
  // A bare repository has no folder of its own around it.
  return basename((origin ?? (basename(common) === ".git" ? dirname(common) : common)).replace(/[/\\]+$/, "").replace(/^[^/]*:/, "").replace(/\.git$/, ""))
}

const longest = 50

/** `effect-ci-<project>`, in the letters and length every resource named after a host allows (host-profile.ts).
 * Undefined when nothing of the project's name is left. */
export const hostNameFor = (project: string): string | undefined => {
  const plain = project.toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "")
  if (!plain) return undefined
  const name = plain === "effect-ci" || plain.startsWith("effect-ci-") ? plain : `effect-ci-${plain}`
  if (name.length <= longest) return name
  // Two long names that begin alike stay apart.
  return `${name.slice(0, longest - 9).replace(/-+$/, "")}-${createHash("sha256").update(project).digest("hex").slice(0, 8)}`
}

/** What tells a project from another of its name: its `origin` however it is written and without its credentials, then its repository's folder. */
const projectIds = (cwd: string): ReadonlyArray<string> => {
  const origin = git(cwd, "config", "--get", "remote.origin.url")
    ?.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "").replace(/^[^@/]*@/, "").replace(/^([^/:]+):(?:\d+\/)?/, "$1/").replace(/\/+$/, "").replace(/\.git$/, "").toLowerCase()
  return [origin, git(cwd, "rev-parse", "--path-format=absolute", "--git-common-dir")].filter(id => id !== undefined && id !== "") as string[]
}

export interface HostChoice extends HostProject {
  readonly name: string
}

/** The host `ci setup` and `ci teardown` mean: `--name`, then the one the project's Git remotes point at, then one named after it. */
export const chooseHost = (cwd: string, asked: string | undefined): HostChoice => {
  const project = projectName(cwd), origin = projectHost(cwd), own = project ? hostNameFor(project) : undefined
  const about = { asked: asked !== undefined, origin, own, ids: projectIds(cwd), repository: project && repositoryName(cwd) }
  if (asked) return { ...about, name: asked }
  if (origin) {
    const name = /^([a-z0-9-]+)\.[a-z0-9-]+\.workers\.dev$/.exec(new URL(origin).hostname)?.[1]
    if (name) return { ...about, name }
    throw Error(`This project is on ${origin}, which doesn't say the host's name. Pass --name <host>`)
  }
  if (!project) throw Error("Run this in your project's Git repository: the host is named after it. Or pass --name <host>")
  if (!own) throw Error(`No host name can be made of ${JSON.stringify(project)}. Pass --name <host>`)
  return { ...about, name: own }
}
