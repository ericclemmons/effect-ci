import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { basename, dirname } from "node:path"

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

export interface HostChoice {
  readonly name: string
  /** Named after a project whose Git remotes don't point at it: one the state holds already is another project's. */
  readonly unclaimed: boolean
}

/** The host `ci setup` and `ci teardown` mean: `--name`, then the one the project's Git remotes point at, then one named after it. */
export const chooseHost = (cwd: string, asked: string | undefined): HostChoice => {
  if (asked) return { name: asked, unclaimed: false }
  const host = projectHost(cwd)
  if (host) {
    const name = /^([a-z0-9-]+)\.[a-z0-9-]+\.workers\.dev$/.exec(new URL(host).hostname)?.[1]
    if (name) return { name, unclaimed: false }
    throw Error(`This project is on ${host}, which doesn't say the host's name. Pass --name <host>`)
  }
  const project = projectName(cwd)
  if (!project) throw Error("Run this in your project's Git repository: the host is named after it. Or pass --name <host>")
  const name = hostNameFor(project)
  if (!name) throw Error(`No host name can be made of ${JSON.stringify(project)}. Pass --name <host>`)
  return { name, unclaimed: true }
}
