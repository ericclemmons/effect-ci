import { execFileSync, spawnSync } from "node:child_process"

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

/** A short-lived write token from the caller's own `cf` login, unless one is supplied. */
export const artifactsPushToken = (target: ArtifactsTarget): string => {
  if (process.env.EFFECT_CI_ARTIFACTS_TOKEN) return process.env.EFFECT_CI_ARTIFACTS_TOKEN
  const output = execFileSync("cf", ["artifacts", "namespaces", "tokens", "create", target.namespace,
    "--repo", target.repo, "--scope", "write", "--ttl", "600"], { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] })
  const token = (JSON.parse(output) as { plaintext?: unknown }).plaintext
  if (typeof token !== "string" || !token) throw new Error("cf did not return an Artifacts token")
  return token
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
  token: string, quiet = false): number =>
  spawnSync("git", ["push", ...(quiet ? ["--quiet"] : []), target.remote, ...[refspecs].flat()], {
    cwd: root,
    stdio: ["ignore", quiet ? "ignore" : "inherit", quiet ? "ignore" : "inherit"],
    env: { ...process.env, GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "http.extraHeader",
      GIT_CONFIG_VALUE_0: `Authorization: Bearer ${token}`, GIT_TERMINAL_PROMPT: "0" },
  }).status ?? 1
