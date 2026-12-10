import { execFileSync, spawn } from "node:child_process"

/** The host is the Git remote: https://<host>/git/<repo>.git. It keeps the
 * repository in its own Cloudflare Artifacts namespace, mints the storage tokens
 * itself, streams each pushed commit's run back as `remote:` lines, and moves the
 * default branch only to a commit that passed. */
export interface HostRemote {
  readonly remote: string
  readonly repo: string
}

const hostGitPath = /^\/git\/([A-Za-z0-9][A-Za-z0-9_.-]{0,99}?)\.git$/
const artifactsRemote = /^https:\/\/[a-f0-9]{32}\.artifacts\.cloudflare\.net\/git\/[a-z0-9][a-z0-9_-]{0,62}\/([A-Za-z0-9][A-Za-z0-9_.-]{0,99}?)\.git$/

export const hasGitRemote = (root: string, name: string): boolean => {
  try { execFileSync("git", ["remote", "get-url", name], { cwd: root, stdio: "ignore" }); return true }
  catch { return false }
}

const remoteUrl = (root: string, name: string): string | undefined => {
  try { return execFileSync("git", ["remote", "get-url", name], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() }
  catch { return undefined }
}

/** `name` when it is this host's Git URL. */
export const hostRemote = (root: string, name: string, hostOrigin: string): HostRemote | undefined => {
  const remote = remoteUrl(root, name)
  if (!remote) return undefined
  try {
    const url = new URL(remote)
    const repo = url.origin === hostOrigin ? hostGitPath.exec(url.pathname)?.[1] : undefined
    return repo ? { remote: `${url.origin}${url.pathname}`, repo } : undefined
  } catch { return undefined }
}

/** The repository name of an older remote that pointed at the host's Artifacts storage directly. */
export const directArtifactsRepo = (root: string, name: string): string | undefined =>
  artifactsRemote.exec(remoteUrl(root, name) ?? "")?.[1]

/** Point `name` at the host's Git URL for `repo`, adding the remote if needed. */
export const useHostRemote = (root: string, name: string, hostOrigin: string, repo: string): HostRemote => {
  const remote = `${hostOrigin}/git/${repo}.git`
  execFileSync("git", hasGitRemote(root, name) ? ["remote", "set-url", name, remote] : ["remote", "add", name, remote], { cwd: root })
  return { remote, repo }
}

/** Git with the host's credentials as request headers, scoped to the host and
 * never written to argv, the remote URL or Git config files. */
export const hostGitEnvironment = (hostOrigin: string, headers: Headers): NodeJS.ProcessEnv => {
  const values = [...headers].filter(([name]) => /^(authorization|cf-access-[a-z-]+)$/i.test(name)).map(([name, value]) => `${name}: ${value}`)
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_COUNT: String(values.length) }
  values.forEach((value, index) => {
    env[`GIT_CONFIG_KEY_${index}`] = `http.${hostOrigin}/.extraHeader`
    env[`GIT_CONFIG_VALUE_${index}`] = value
  })
  return env
}

export interface PushResult {
  readonly status: number
  /** What the host said (`remote: effect-ci: …`), without the prefix. */
  readonly lines: ReadonlyArray<string>
}

/** `git push <remote> <refspecs>`, showing Git's own output (text) and collecting the host's lines. */
export const gitPush = (root: string, target: HostRemote, refspecs: ReadonlyArray<string>, env: NodeJS.ProcessEnv,
  show: boolean): Promise<PushResult> => new Promise((resolve, reject) => {
  const child = spawn("git", ["push", "--progress", target.remote, ...refspecs], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] })
  const lines: string[] = []
  let buffer = ""
  child.stdout.on("data", chunk => { if (show) process.stdout.write(chunk) })
  child.stderr.on("data", (chunk: Buffer) => {
    if (show) process.stderr.write(chunk)
    buffer += chunk.toString("utf8")
    const parts = buffer.split(/\r?\n|\r/)
    buffer = parts.pop() ?? ""
    for (const part of parts) {
      const line = part.match(/^remote: effect-ci: (.*?)\s*$/)?.[1]
      if (line !== undefined) lines.push(line)
    }
  })
  child.on("error", reject)
  child.on("close", status => resolve({ status: status ?? 1, lines }))
})

/** Fetch one ref from the host, so ancestry can be checked locally. */
export const gitFetch = (root: string, target: HostRemote, ref: string, env: NodeJS.ProcessEnv): string | undefined => {
  try {
    execFileSync("git", ["fetch", "--quiet", target.remote, ref], { cwd: root, env, stdio: "ignore" })
    return execFileSync("git", ["rev-parse", "FETCH_HEAD"], { cwd: root, encoding: "utf8" }).trim()
  } catch { return undefined }
}

/** The host's default branch (the protected one) and where it is; undefined when Git could not read the remote. */
export const remoteHead = (root: string, target: HostRemote, env: NodeJS.ProcessEnv):
  { readonly defaultBranch?: string; readonly head?: string } | undefined => {
  try {
    const listed = execFileSync("git", ["ls-remote", "--symref", target.remote, "HEAD"], { cwd: root, env, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })
    const defaultBranch = listed.match(/^ref: refs\/heads\/(\S+)\tHEAD$/m)?.[1]
    const head = listed.match(/^([0-9a-f]{40})\tHEAD$/m)?.[1]
    return { ...(defaultBranch ? { defaultBranch } : {}), ...(head ? { head } : {}) }
  } catch { return undefined }
}
