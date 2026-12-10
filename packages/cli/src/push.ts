import { execFileSync, spawnSync } from "node:child_process"
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

const artifactsRemote = /^https:\/\/[a-f0-9]{32}\.artifacts\.cloudflare\.net\/git\/([a-z0-9][a-z0-9_-]{0,62})\/([A-Za-z0-9][A-Za-z0-9_.-]{0,99}?)\.git$/

export interface ArtifactsTarget {
  readonly remote: string
  readonly namespace: string
  readonly repo: string
}

/** The Artifacts remote named `cloudflare`, or the one passed with `--to`. */
export const hasGitRemote = (root: string, name: string): boolean => {
  try { execFileSync("git", ["remote", "get-url", name], { cwd: root, stdio: "ignore" }); return true }
  catch { return false }
}

export const artifactsTarget = (root: string, name: string): ArtifactsTarget | undefined => {
  let remote: string
  try { remote = execFileSync("git", ["remote", "get-url", name], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() }
  catch { return undefined }
  const match = artifactsRemote.exec(remote)
  return match ? { remote, namespace: match[1]!, repo: match[2]! } : undefined
}

/** Must match the host's `artifactsRunId`: one run per pushed commit. */
export const artifactsRunId = (repo: string, revision: string): string =>
  `artifacts-${repo.replace(/[^A-Za-z0-9_-]/g, "-").slice(0, 48)}-${revision}`

/** Push tokens are minted once per machine and repository, then reused until
 * a day before they expire: minting one costs a `cf` API call (1.5-3 s) on
 * every push otherwise. The cache is a 0600 file beside the host credentials. */
const tokenTtlSeconds = 30 * 24 * 60 * 60
const tokenCachePath = () => join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "effect-ci", "artifacts-tokens.json")
type TokenCache = Record<string, { readonly token: string; readonly expiresAt: number }>
const readTokenCache = (): TokenCache => {
  try {
    const parsed = JSON.parse(readFileSync(tokenCachePath(), "utf8")) as unknown
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as TokenCache : {}
  } catch { return {} }
}
const writeTokenCache = (cache: TokenCache) => {
  const path = tokenCachePath()
  mkdirSync(join(path, ".."), { recursive: true, mode: 0o700 })
  const temporary = `${path}.${process.pid}.tmp`
  writeFileSync(temporary, JSON.stringify(cache), { mode: 0o600 })
  chmodSync(temporary, 0o600)
  renameSync(temporary, path)
}
const tokenKey = (target: ArtifactsTarget) => target.remote

/** Whether Git already sends its own Authorization header to this remote
 * (`git config http.<url>.extraHeader`); then no token is needed at all. */
export const gitSendsArtifactsAuth = (root: string, target: ArtifactsTarget): boolean => {
  try {
    return execFileSync("git", ["config", "--get-urlmatch", "http.extraHeader", target.remote],
      { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).toLowerCase().includes("authorization:")
  } catch { return false }
}

/** A write token: EFFECT_CI_ARTIFACTS_TOKEN, else this machine's cached one, else
 * one minted with the caller's own `cf` login. `fresh` skips the cache (after a
 * rejected push). Returns whether the token came from the cache. */
export const artifactsPushToken = (target: ArtifactsTarget, fresh = false): { readonly token: string; readonly cached: boolean } => {
  if (process.env.EFFECT_CI_ARTIFACTS_TOKEN) return { token: process.env.EFFECT_CI_ARTIFACTS_TOKEN, cached: false }
  const cache = readTokenCache()
  const entry = cache[tokenKey(target)]
  if (!fresh && typeof entry?.token === "string" && entry.token && entry.expiresAt > Date.now() + 24 * 60 * 60 * 1000)
    return { token: entry.token, cached: true }
  const output = execFileSync("cf", ["artifacts", "namespaces", "tokens", "create", target.namespace,
    "--repo", target.repo, "--scope", "write", "--ttl", String(tokenTtlSeconds)], { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] })
  const parsed = JSON.parse(output) as { plaintext?: unknown; expires_at?: unknown }
  const token = parsed.plaintext
  if (typeof token !== "string" || !token) throw new Error("cf did not return an Artifacts token")
  const expiresAt = typeof parsed.expires_at === "string" ? Date.parse(parsed.expires_at) : Date.now() + tokenTtlSeconds * 1000
  try { writeTokenCache({ ...cache, [tokenKey(target)]: { token, expiresAt } }) } catch { /* reuse is an optimization */ }
  return { token, cached: false }
}

const cf = (...args: ReadonlyArray<string>): unknown =>
  JSON.parse(execFileSync("cf", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }))

/** First push: create the repository in the host's namespace, subscribe its
 * pushes to the host's queue (hosts without a Workflow event subscription), and
 * add the `cloudflare` remote. Uses the caller's own `cf` login; the host never
 * receives account credentials. */
export const setupArtifactsRemote = (root: string, name: string, repo: string,
  host: { readonly namespace: string; readonly queue?: string }, branch: string, log: (line: string) => void,
): ArtifactsTarget => {
  let remote: string
  try {
    remote = (cf("artifacts", "namespaces", "repos", "get", repo, "--namespace", host.namespace) as { remote: string }).remote
  } catch {
    remote = (cf("artifacts", "namespaces", "repos", "create", host.namespace, "--name", repo, "--default-branch", branch) as { remote: string }).remote
    log(`Created Artifacts repository ${host.namespace}/${repo}`)
  }
  if (host.queue) subscribeToQueue(host.namespace, host.queue, repo, log)
  execFileSync("git", ["remote", "add", name, remote], { cwd: root })
  log(`Added Git remote ${name} → ${remote}`)
  const match = artifactsRemote.exec(remote)
  if (!match) throw new Error("Artifacts returned an unexpected remote URL")
  return { remote, namespace: match[1]!, repo: match[2]! }
}

const subscribeToQueue = (namespace: string, queueName: string, repo: string, log: (line: string) => void) => {
  const host = { namespace, queue: queueName }
  const queue = (cf("queues", "list") as ReadonlyArray<{ queue_id: string; queue_name: string }>)
    .find(entry => entry.queue_name === host.queue)
  if (!queue) throw new Error(`Queue ${host.queue} not found; deploy the host first`)
  const subscription = `${host.queue}-${repo}`.slice(0, 64)
  const listed = cf("queues", "subscriptions", "list") as ReadonlyArray<{ name: string }> | { result?: ReadonlyArray<{ name: string }> }
  const existing = (Array.isArray(listed) ? listed : (listed as { result?: ReadonlyArray<{ name: string }> }).result ?? [])
    .some(entry => entry.name === subscription)
  if (!existing) {
    cf("queues", "subscriptions", "create", "--body", JSON.stringify({
      name: subscription, enabled: true, events: ["pushed"],
      source: { type: "artifacts.repo", namespace: host.namespace, repo_name: repo },
      destination: { type: "queues.queue", queue_id: queue.queue_id },
    }))
    log(`Subscribed ${host.namespace}/${repo} pushes to ${host.queue}`)
  }
}

/** Push without putting the token in argv, the remote URL or Git config files. */
export const pushToArtifacts = (root: string, target: ArtifactsTarget, refspecs: string | ReadonlyArray<string>,
  token: string | undefined, quiet = false): number =>
  spawnSync("git", ["push", ...(quiet ? ["--quiet"] : []), target.remote, ...[refspecs].flat()], {
    cwd: root,
    stdio: ["ignore", quiet ? "ignore" : "inherit", quiet ? "ignore" : "inherit"],
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", ...(token ? { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "http.extraHeader",
      GIT_CONFIG_VALUE_0: `Authorization: Bearer ${token}` } : {}) },
  }).status ?? 1

const authEnvironment = (token: string | undefined) => ({ ...process.env, GIT_TERMINAL_PROMPT: "0",
  ...(token ? { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "http.extraHeader", GIT_CONFIG_VALUE_0: `Authorization: Bearer ${token}` } : {}) })

/** Where commits wait while the host checks them; the host starts no run for these refs. */
export const candidateRef = (revision: string) => `refs/effect-ci/candidates/${revision}`

/** The repository's default branch and the commit `branch` is at (all zeros if it does not exist), or undefined when Git could not read the remote. */
export const remoteBranch = (root: string, target: ArtifactsTarget, branch: string, token: string | undefined):
  { readonly defaultBranch?: string; readonly head: string } | undefined => {
  const listed = spawnSync("git", ["ls-remote", "--symref", target.remote, "HEAD", `refs/heads/${branch}`],
    { cwd: root, encoding: "utf8", env: authEnvironment(token) })
  if (listed.status !== 0) return undefined
  const lines = listed.stdout.split("\n")
  const defaultBranch = lines.map(line => line.match(/^ref: refs\/heads\/(\S+)\tHEAD$/)?.[1]).find(Boolean)
  const head = lines.map(line => line.match(new RegExp(`^([0-9a-f]{40})\\trefs/heads/${branch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`))?.[1]).find(Boolean)
  return { ...(defaultBranch ? { defaultBranch } : {}), head: head ?? "0".repeat(40) }
}

/** Fetch one commit from the remote, so ancestry can be checked locally. */
export const fetchRevision = (root: string, target: ArtifactsTarget, revision: string, token: string | undefined): boolean =>
  spawnSync("git", ["fetch", "--quiet", target.remote, revision], { cwd: root, stdio: "ignore", env: authEnvironment(token) }).status === 0
