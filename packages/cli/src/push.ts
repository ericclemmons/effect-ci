import { execFileSync, spawnSync } from "node:child_process"

const artifactsRemote = /^https:\/\/[a-f0-9]{32}\.artifacts\.cloudflare\.net\/git\/([a-z0-9][a-z0-9_-]{0,62})\/([A-Za-z0-9][A-Za-z0-9_.-]{0,99}?)\.git$/

export interface ArtifactsTarget {
  readonly remote: string
  readonly namespace: string
  readonly repo: string
}

/** The Artifacts remote named `cloudflare`, or the one passed with `--to`. */
export const artifactsTarget = (root: string, name: string): ArtifactsTarget | undefined => {
  let remote: string
  try { remote = execFileSync("git", ["remote", "get-url", name], { cwd: root, encoding: "utf8" }).trim() }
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

/** Push without putting the token in argv, the remote URL or Git config files. */
export const pushToArtifacts = (root: string, target: ArtifactsTarget, refspec: string, token: string): number =>
  spawnSync("git", ["push", target.remote, refspec], {
    cwd: root,
    stdio: ["ignore", "inherit", "inherit"],
    env: { ...process.env, GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "http.extraHeader",
      GIT_CONFIG_VALUE_0: `Authorization: Bearer ${token}`, GIT_TERMINAL_PROMPT: "0" },
  }).status ?? 1
