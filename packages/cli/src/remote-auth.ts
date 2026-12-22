import { execFileSync } from "node:child_process"
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { basename, dirname, join } from "node:path"
import { remoteOrigin } from "./remote-protocol.ts"

export const remoteProfilePath = () => process.env.EFFECT_CI_REMOTE_PROFILE || join(homedir(), ".config", "effect-ci", "remotes.json")

/** User-owned, private machine configuration, never checked-out project code. */
export const readRemoteProfile = (repository: string, path = remoteProfilePath()): {
  url: string; token: string
} | undefined => {
  if (!existsSync(path)) return undefined
  const file = lstatSync(path)
  if (!file.isFile() || file.isSymbolicLink() || file.size > 65_536 ||
      (process.platform !== "win32" && ((file.mode & 0o077) !== 0 || file.uid !== process.getuid?.()))) {
    throw new Error("Effect CI remote profile must be a private, user-owned file (mode 600)")
  }
  const value = JSON.parse(readFileSync(path, "utf8"))
  if (value.version !== 1 || !Array.isArray(value.remotes) || value.remotes.length > 32) {
    throw new Error("Invalid Effect CI remote profile")
  }
  const normalize = (repo: string) => repo.replace(/\.git$/, "")
  const matches = value.remotes.filter((entry: any) => typeof entry.repository === "string" &&
    normalize(entry.repository) === normalize(repository))
  if (matches.length > 1) throw new Error("Ambiguous Effect CI remote profile")
  const entry = matches[0]
  if (!entry) return undefined
  if (typeof entry.url !== "string" || typeof entry.token !== "string" ||
      !entry.token || entry.token.length > 8192 || /[\r\n]/.test(entry.token)) {
    throw new Error("Invalid Effect CI remote profile")
  }
  return { url: remoteOrigin(entry.url), token: entry.token }
}

const jwt = /^[\w-]+\.[\w-]+\.[\w-]+$/

/** Only what `cf`/`cloudflared` need to find the user's Access session. */
const accessEnvironment = (): NodeJS.ProcessEnv => {
  const allowed = ["PATH", "HOME", "USER", "LOGNAME", "TMPDIR", "XDG_CONFIG_HOME", "XDG_CACHE_HOME"]
  return Object.fromEntries(allowed.filter(key => process.env[key] !== undefined).map(key => [key, process.env[key]!]))
}

/** Prefer the `cf` CLI (`cf access token`); fall back to `cloudflared` when `cf`
 * is missing or fails. Both read the same Access session store. */
export const readAccessToken = (origin: string,
  exec: (file: string, args: ReadonlyArray<string>) => string = (file, args) => execFileSync(file, args, {
    encoding: "utf8", timeout: 15_000, maxBuffer: 65_536, stdio: ["ignore", "pipe", "pipe"], env: accessEnvironment(),
  })): string => {
  const attempts: ReadonlyArray<readonly [string, ReadonlyArray<string>]> = [
    ["cf", ["access", "token", origin, "--quiet"]],
    ["cloudflared", ["access", "token", "--app", origin]],
  ]
  let failure: unknown
  for (const [file, args] of attempts) {
    try {
      // Tools may print update notices; keep only the token line.
      const token = exec(file, args).split(/\r?\n/).map(line => line.trim()).find(line => jwt.test(line))
      if (token) return token
    } catch (error) { failure = error }
  }
  throw failure ?? new Error("No Access token")
}

/** Reads the existing Access session; never prompts. Credentials are never printed
 * or forwarded to the subprocess environment.
 */
export const cachedAccessToken = (url: string, read: (origin: string) => string = readAccessToken): string | undefined => {
  const origin = new URL(remoteOrigin(url))
  if (origin.protocol !== "https:") return undefined
  try {
    const token = read(origin.origin).trim()
    return token.length <= 32_768 && jwt.test(token) ? token : undefined
  } catch { return undefined }
}

/** `signIns`: which of the login tool's own files holds each host's session, by name. Never a token.
 * `sessions`: that tool's folder, the same for `cf` and `cloudflared`. */
export interface SignInFiles { readonly signIns: string; readonly sessions: string }
export const signInFiles = (): SignInFiles => ({
  signIns: join(dirname(process.env.EFFECT_CI_CONFIG || join(homedir(), ".config", "effect-ci", "config.json")), "sign-ins.json"),
  sessions: join(homedir(), ".cloudflared"),
})

/** A private file of this user's, or undefined. */
const readPrivate = (path: string): string | undefined => {
  try {
    const file = lstatSync(path)
    if (!file.isFile() || file.size > 65_536 || (process.platform !== "win32" && ((file.mode & 0o077) !== 0 || file.uid !== process.getuid?.()))) return undefined
    return readFileSync(path, "utf8").trim()
  } catch { return undefined }
}
const readSignIns = (path: string): Record<string, unknown> => {
  try { return Object.assign(Object.create(null), JSON.parse(readPrivate(path) ?? "{}")) as Record<string, unknown> } catch { return {} }
}
/** Losing this file only costs the time of asking the login tool again. */
const writeSignIns = (path: string, signIns: Record<string, unknown>) => {
  const partial = `${path}.${process.pid}`
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    writeFileSync(partial, `${JSON.stringify(signIns, null, 2)}\n`, { mode: 0o600 })
    renameSync(partial, path)
  } catch { rmSync(partial, { force: true }) }
}

/** The session `cf access token` would answer with, read from the login tool's own file: starting `cf` takes
 * half a second. The token has no second copy, so signing out, which deletes that file, ends it here too. */
export const storedAccessToken = (origin: string, files = signInFiles()): string | undefined => {
  const name = readSignIns(files.signIns)[origin]
  if (typeof name !== "string" || basename(name) !== name) return undefined
  const token = readPrivate(join(files.sessions, name))
  return token && jwt.test(token) ? token : undefined
}

/** Remembers which file holds `token`, which the login tool just answered with. */
export const rememberSignIn = (origin: string, token: string, files = signInFiles()): void => {
  let names: string[] = []
  try { names = readdirSync(files.sessions) } catch { /* the tool keeps its sessions elsewhere */ }
  const name = names.find(name => readPrivate(join(files.sessions, name)) === token)
  const signIns = readSignIns(files.signIns)
  if (name && signIns[origin] !== name) writeSignIns(files.signIns, { ...signIns, [origin]: name })
}

/** The host refused the session, or is gone: ask the login tool next time. */
export const forgetSignIn = (origin: string, files = signInFiles()): void => {
  const { [origin]: known, ...rest } = readSignIns(files.signIns)
  if (known !== undefined) writeSignIns(files.signIns, rest)
}
