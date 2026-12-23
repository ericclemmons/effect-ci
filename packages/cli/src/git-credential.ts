import { execFileSync } from "node:child_process"
import { realpathSync } from "node:fs"
import { accessLogin, redactedSpawn, readUserConfig } from "./login.ts"
import { cachedAccessToken, forgetSignIn, rememberSignIn, signInFiles, storedAccessToken, type SignInFiles } from "./remote-auth.ts"

/** Git's credential helper for an effect-ci host: `git push` asks it for the
 * host's sign-in and sends it as HTTP Basic (user `effect-ci`, password = token).
 * The token is the host's Access JWT from `ci login` (refreshed with a
 * browser login when it expired), an Access service token exchanged for one, or
 * the host API token. No token is stored: `store` does nothing, and `erase` (the host
 * refused it) only forgets where the login tool keeps it. */

export const parseCredential = (input: string): Record<string, string> =>
  Object.fromEntries(input.split(/\r?\n/).filter(line => line.includes("=")).map(line => {
    const index = line.indexOf("=")
    return [line.slice(0, index), line.slice(index + 1)]
  }))

const jwtExpiry = (token: string): number | undefined => {
  try {
    const payload = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8")) as { exp?: unknown }
    return typeof payload.exp === "number" ? payload.exp : undefined
  } catch { return undefined }
}
/** A JWT that has not expired (with a minute to spare). */
export const freshAccessToken = (token: string | undefined, now = Date.now() / 1000): token is string => {
  if (!token) return false
  const exp = jwtExpiry(token)
  return exp === undefined || exp - 60 > now
}

export interface TokenSources {
  readonly env?: NodeJS.ProcessEnv
  /** The host `ci login` remembered. */
  readonly configured?: () => string | undefined
  /** `cf access token <origin>`: the Access session, never prompting. */
  readonly accessToken?: (origin: string) => string | undefined
  readonly files?: SignInFiles
  /** `cf access login <origin>`, with its output kept off Git's stdout. */
  readonly login?: (origin: string) => void
  readonly fetch?: typeof fetch
  readonly now?: () => number
  /** A person is at the terminal (and not CI): only then may an expired session open a browser login. */
  readonly interactive?: boolean
}

/** Access hands a service token's JWT back as the CF_Authorization cookie. */
const exchangeServiceToken = async (origin: string, id: string, secret: string, fetcher: typeof fetch) => {
  const response = await fetcher(`${origin}/`, { redirect: "manual", signal: AbortSignal.timeout(15_000),
    headers: { "cf-access-client-id": id, "cf-access-client-secret": secret } })
  const cookies = response.headers.getSetCookie?.() ?? [response.headers.get("set-cookie") ?? ""]
  return cookies.map(cookie => /(?:^|[;,]\s*)CF_Authorization=([\w-]+\.[\w-]+\.[\w-]+)/.exec(cookie)?.[1]).find(Boolean)
}

/** The token for `origin`, or undefined when there is no way to sign in. */
export const hostToken = async (origin: string, sources: TokenSources = {}): Promise<string | undefined> => {
  const env = sources.env ?? process.env
  const now = (sources.now ?? (() => Math.floor(Date.now() / 1000)))()
  const configured = (() => {
    try { const url = env.EFFECT_CI_REMOTE_URL ?? (sources.configured ?? (() => readUserConfig().remoteUrl))(); return url ? new URL(url).origin : undefined }
    catch { return undefined }
  })()
  // The API token and env tokens belong to the configured host only.
  if (configured === origin) {
    if (env.EFFECT_CI_REMOTE_TOKEN) return env.EFFECT_CI_REMOTE_TOKEN
    if (env.CF_ACCESS_TOKEN) return env.CF_ACCESS_TOKEN
    if (env.CF_ACCESS_CLIENT_ID && env.CF_ACCESS_CLIENT_SECRET)
      return exchangeServiceToken(origin, env.CF_ACCESS_CLIENT_ID, env.CF_ACCESS_CLIENT_SECRET, sources.fetch ?? fetch)
  }
  const read = sources.accessToken ?? ((value: string) => cachedAccessToken(value))
  const files = sources.files ?? signInFiles()
  const stored = storedAccessToken(origin, files)
  if (freshAccessToken(stored, now)) return stored
  const session = read(origin)
  if (freshAccessToken(session, now)) {
    rememberSignIn(origin, session, files)
    return session
  }
  if (!origin.startsWith("https:")) return undefined
  if (!(sources.interactive ?? (Boolean(process.stderr.isTTY) && !env.CI))) return undefined
  ;(sources.login ?? loginQuietly)(origin)
  const renewed = read(origin)
  if (!freshAccessToken(renewed, now)) return undefined
  rememberSignIn(origin, renewed, files)
  return renewed
}

const loginQuietly = (origin: string) => {
  // Git reads the helper's stdout; the browser login talks on stderr.
  accessLogin(origin, redactedSpawn(2))
}

/** `ci git-credential <get|store|erase>` (Git's helper protocol on stdin/stdout). */
export const runGitCredential = async (action: string | undefined, input: string, sources: TokenSources = {}): Promise<string> => {
  if (action !== "get" && action !== "erase") return ""
  const request = parseCredential(input)
  if (!request.host || (request.protocol !== "https" && !(request.protocol === "http" && /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(request.host))))
    return ""
  const origin = `${request.protocol}://${request.host}`
  if (action === "erase") {
    forgetSignIn(origin, sources.files)
    return ""
  }
  const token = await hostToken(origin, sources)
  if (!token) return ""
  const exp = jwtExpiry(token)
  return `username=effect-ci\npassword=${token}\n${exp ? `password_expiry_utc=${exp}\n` : ""}`
}

const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`

/** How Git runs this CLI's helper: the same node and script, so an older effect-ci on PATH can't answer.
 * Git also asks it to `store` what it just gave: the shell answers that, without starting node. */
export const helperCommand = (node = process.execPath, script = process.argv[1] ?? "effect-ci") => {
  let resolved = script
  try { resolved = realpathSync(script) } catch { /* keep as given */ }
  return `!f() { test "$1" = store || ${quote(node)} ${quote(resolved)} git-credential "$1"; }; f`
}

const proactiveKey = (origin: string) => `http.${origin}.proactiveAuth`

/** Point Git at the helper for `origin` (global config). The empty entry first
 * drops other helpers (a keychain) for this host, so a stale token is never replayed.
 * Git (2.46+; an older one ignores the key) then signs in on its first request to that origin, instead of asking
 * without and being refused. Not on plain http: a local host may want no sign-in, and Git would prompt for one.
 * Returns whether the config changed. */
export const installGitCredentialHelper = (origin: string, command = helperCommand(),
  git: (args: ReadonlyArray<string>) => string = args => execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })): boolean => {
  const host = new URL(origin)
  const set = (key: string, values: ReadonlyArray<string>) => {
    let current: string[] = []
    try { current = git(["config", "--global", "--get-all", key]).split("\n").slice(0, -1) } catch { /* unset */ }
    if (current.length === values.length && current.every((value, index) => value === values[index])) return false
    try { git(["config", "--global", "--unset-all", key]) } catch { /* unset */ }
    for (const value of values) git(["config", "--global", "--add", key, value])
    return true
  }
  const signsInFirst = host.protocol === "https:" && set(proactiveKey(host.origin), ["basic"])
  return set(`credential.${host.origin}.helper`, ["", command]) || signsInFirst
}

/** Remove the helpers `ci login` / `ci push` installed for a torn-down host's workers.dev origin.
 * Returns the config keys removed. */
export const removeGitCredentialHelpers = (host: string,
  git: (args: ReadonlyArray<string>) => string = args => execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }),
  forget: (origin: string) => void = forgetSignIn): ReadonlyArray<string> => {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(host)) return []
  let keys: string[] = []
  try { keys = git(["config", "--global", "--name-only", "--get-regexp", `^credential\\.https://${host}\\.[a-z0-9-]+\\.workers\\.dev\\.helper$`]).split("\n").filter(Boolean) } catch { /* none */ }
  const unique = [...new Set(keys)]
  for (const key of unique) {
    const origin = key.slice("credential.".length, -".helper".length)
    git(["config", "--global", "--unset-all", key])
    try { git(["config", "--global", "--unset-all", proactiveKey(origin)]) } catch { /* unset */ }
    forget(origin)
  }
  return unique
}
