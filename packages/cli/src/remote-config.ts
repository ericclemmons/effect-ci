import { existsSync, lstatSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { parseEnv } from "node:util"
import { remoteOrigin } from "./remote-protocol.ts"

/** Endpoint discovery only; startup loads ignored local credentials separately. */
export const readProjectRemote = (root: string): { url?: string } => {
  const read = (name: string) => {
    const path = join(root, name)
    if (!existsSync(path)) return {}
    const stat = lstatSync(path)
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 65_536)
      throw new Error("Invalid remote configuration file")
    const values = parseEnv(readFileSync(path, "utf8"))
    return values
  }
  const shared = read(".env"), local = read(".env.local")
  const oidc = readProjectOidc(root)
  const url = local.EFFECT_CI_REMOTE_URL || shared.EFFECT_CI_REMOTE_URL ||
    (typeof oidc?.issuer === "string" ? oidc.issuer : undefined)
  return { ...(url ? { url: remoteOrigin(url) } : {}) }
}

/** The host a clone's remote URL names: https://<host>/git/<repo>.git is a host's Git URL (#839). */
export const cloneHost = (remote: string | undefined): string | undefined => {
  if (!remote) return undefined
  try {
    const url = new URL(remote)
    return (url.protocol === "https:" || url.protocol === "http:") && /^\/git\/[A-Za-z0-9][A-Za-z0-9_.-]{0,99}?\.git$/.test(url.pathname)
      ? url.origin : undefined
  } catch { return undefined }
}

export const resolveRemote = (
  environment: { EFFECT_CI_REMOTE_URL?: string; EFFECT_CI_REMOTE_TOKEN?: string },
  profile?: { url: string; token: string },
  project?: { url?: string },
  user?: { remoteUrl?: string },
  /** The host the clone's `origin` is a Git URL of: a clone of one host never talks to another. */
  clone?: string,
) => {
  // Explicit env first, then the clone's own host; the host remembered by `ci login` last.
  const configured = environment.EFFECT_CI_REMOTE_URL || clone || profile?.url || project?.url || user?.remoteUrl
  const url = configured ? remoteOrigin(configured) : undefined
  // A different URL must never inherit a machine/project credential.
  const token = environment.EFFECT_CI_REMOTE_TOKEN ||
    (url && profile && remoteOrigin(profile.url) === url ? profile.token : undefined)
  return { url, token }
}

/** Public enrollment metadata; sharing a host URL alone does not opt into remote execution. */
export const readProjectOidc = (root: string): { issuer?: unknown; repository?: unknown } | undefined => {
  const path = join(root, ".cloudflare/ci/oidc.json")
  if (!existsSync(path)) return undefined
  const file = lstatSync(path)
  if (!file.isFile() || file.isSymbolicLink() || file.size > 8192) throw new Error("Invalid OIDC configuration file")
  return JSON.parse(readFileSync(path, "utf8"))
}
