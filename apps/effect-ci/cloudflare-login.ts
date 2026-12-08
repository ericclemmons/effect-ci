// Setup authenticates with the user's `cf auth login`. `@cloudflare/workers-auth`
// is the library cf itself uses to store, decrypt and refresh that login.
import { createCfAuth } from "@cloudflare/workers-auth/cf"

export const LOGIN_HINT = "Run `cf auth login`, then rerun effect-ci setup."
const API = "https://api.cloudflare.com/client/v4"

export type CloudflareLogin = { token: string; accountId: string; email: string | undefined }

const silent = { log() {}, info() {}, warn() {}, error() {}, debug() {}, loggerLevel: "none" }
const cfAuth = () => createCfAuth({
  logger: silent as never, userAgent: "effect-ci",
  prompt: () => Promise.reject(Error(LOGIN_HINT)), select: () => Promise.reject(Error(LOGIN_HINT)),
  isNoDefaultValueProvidedError: () => false,
})

/** The OAuth access token of a cf profile, refreshed when needed; undefined when that profile is not logged in. */
export const cfProfileToken = async (profile: string): Promise<string | undefined> => {
  const auth = cfAuth()
  auth.setProfile(profile)
  try { return await auth.getOAuthTokenFromLocalState() } catch { return undefined }
}

const get = async <T>(token: string, path: string): Promise<T | undefined> => {
  const response = await fetch(`${API}${path}`, { headers: { authorization: `Bearer ${token}` } })
  if (response.status === 401 || response.status === 403) return undefined
  if (!response.ok) throw Error(`Cloudflare API ${path} failed with HTTP ${response.status}`)
  return ((await response.json()) as { result: T }).result
}

/**
 * Resolve Cloudflare credentials for setup: CLOUDFLARE_API_TOKEN when set,
 * otherwise the cf login (CLOUDFLARE_AUTH_PROFILE, or the default profile).
 */
export const cloudflareLogin = async (env: NodeJS.ProcessEnv = process.env): Promise<CloudflareLogin> => {
  const token = env.CLOUDFLARE_API_TOKEN || await cfProfileToken(env.CLOUDFLARE_AUTH_PROFILE || "default")
  if (!token) throw Error(`Not logged in to Cloudflare. ${LOGIN_HINT}`)
  const user = await get<{ email?: string }>(token, "/user").catch(() => undefined)
  let accountId = env.CLOUDFLARE_ACCOUNT_ID
  if (!accountId) {
    const accounts = await get<ReadonlyArray<{ id: string; name: string }>>(token, "/accounts?per_page=50")
    if (!accounts) throw Error(`The Cloudflare login is expired or invalid. ${LOGIN_HINT}`)
    if (accounts.length === 0) throw Error("The Cloudflare login has no accounts")
    if (accounts.length > 1)
      throw Error(`Several Cloudflare accounts are available. Set CLOUDFLARE_ACCOUNT_ID to one of: ${accounts.map(account => `${account.id} (${account.name})`).join(", ")}`)
    accountId = accounts[0]!.id
  }
  return { token, accountId, email: user?.email || undefined }
}
