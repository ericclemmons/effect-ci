import { spawnSync } from "node:child_process"
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { installGitCredentialHelper } from "./git-credential.ts"
import { projectHost } from "./project-host.ts"
import { cachedAccessToken } from "./remote-auth.ts"
import { remoteOrigin } from "./remote-protocol.ts"

/** Machine-level defaults written by `ci login`; never project code. */
export const userConfigPath = (): string =>
  process.env.EFFECT_CI_CONFIG || join(homedir(), ".config", "effect-ci", "config.json")

export const readUserConfig = (path = userConfigPath()): { remoteUrl?: string } => {
  if (!existsSync(path)) return {}
  const file = lstatSync(path)
  if (!file.isFile() || file.isSymbolicLink() || file.size > 8192) throw new Error(`Invalid Effect CI config: ${path}`)
  const value = JSON.parse(readFileSync(path, "utf8")) as { version?: unknown; remoteUrl?: unknown }
  if (value.version !== 1) throw new Error(`Invalid Effect CI config: ${path}`)
  return typeof value.remoteUrl === "string" ? { remoteUrl: remoteOrigin(value.remoteUrl) } : {}
}

export const writeUserConfig = (config: { remoteUrl: string }, path = userConfigPath()): void => {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  writeFileSync(path, JSON.stringify({ version: 1, remoteUrl: remoteOrigin(config.remoteUrl) }, null, 2) + "\n", { mode: 0o600 })
  chmodSync(path, 0o600)
}

type Spawn = (file: string, args: ReadonlyArray<string>) => { status: number | null; error?: Error }

/** An Access token (a JWT) in a login tool's output. */
export const accessTokenPattern = /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+/g
export const redactAccessTokens = (text: string): string => text.replace(accessTokenPattern, "[Access token, not shown]")

// Runs the tool with its stdout piped through redactAccessTokens, streamed: `cf`/`cloudflared access
// login` print the sign-in URL while they wait, then the token itself, which must never reach a
// terminal, a log or a recording. Text after the last whitespace is held until more arrives, so a
// token split across chunks is still caught. Its stderr has the sign-in link between lines of its own:
// say that this is waiting, then the link alone on a line. Exits with the tool's status; 127 when it isn't installed.
const redactor = `
const { spawn } = require("node:child_process")
const [file, ...args] = process.argv.slice(1)
const pattern = new RegExp(${JSON.stringify(accessTokenPattern.source)}, "g")
const redact = text => text.replace(pattern, "[Access token, not shown]")
const child = spawn(file, args, { stdio: ["inherit", "pipe", "pipe"] })
let held = ""
child.stdout.setEncoding("utf8")
child.stdout.on("data", chunk => {
  const text = held + chunk
  const cut = Math.max(text.lastIndexOf("\\n"), text.lastIndexOf(" ")) + 1
  held = text.slice(cut)
  process.stdout.write(redact(text.slice(0, cut)))
})
const around = /^(A browser window should have opened|If the browser failed to open)/
const signIn = /^https:\\/\\/\\S+\\/cdn-cgi\\/access\\/cli\\?/
const say = line => around.test(line) ? "" : signIn.test(line)
  ? "\\nWaiting for you to sign in in the browser. If no tab opened, open this link:\\n\\n" + line : redact(line)
let partial = "", idle
child.stderr.setEncoding("utf8")
child.stderr.on("data", chunk => {
  clearTimeout(idle)
  const lines = (partial + chunk).split(/(?<=\\n)/)
  partial = lines.at(-1).endsWith("\\n") ? "" : lines.pop()
  for (const line of lines) process.stderr.write(say(line))
  // A question ends without a newline: show it.
  idle = setTimeout(() => { if (!/^(A brow|If the|https:)|eyJ/.test(partial)) { process.stderr.write(redact(partial)); partial = "" } }, 200)
})
child.on("error", () => process.exit(127))
child.on("close", code => { clearTimeout(idle); process.stderr.write(say(partial)); process.stdout.write(redact(held)); process.exit(code ?? 1) })
`

/** Runs a login tool with its output redacted, its stdout sent to `stdout` (1, or 2 when stdout is Git's). */
export const redactedSpawn = (stdout: 1 | 2 = 1): Spawn => (file, args) => {
  const result = spawnSync(process.execPath, ["-e", redactor, file, ...args], { stdio: [stdout === 2 ? "ignore" : "inherit", stdout, "inherit"] })
  if (result.error) return result
  return result.status === 127 ? { status: null, error: new Error(`spawn ${file} ENOENT`) } : { status: result.status }
}

const interactive: Spawn = redactedSpawn(1)

/** Browser login through `cf access login`; `cloudflared` only when `cf` isn't installed. */
export const accessLogin = (origin: string, run: Spawn = interactive): "cf" | "cloudflared" => {
  const cf = run("cf", ["access", "login", origin])
  if (!cf.error) {
    if (cf.status === 0) return "cf"
    throw new Error(`cf access login ${origin} failed`)
  }
  const cloudflared = run("cloudflared", ["access", "login", origin])
  if (!cloudflared.error && cloudflared.status === 0) return "cloudflared"
  throw new Error(cloudflared.error
    ? "Install the Cloudflare CLI (npm i -g cf) or cloudflared to sign in to Cloudflare Access"
    : `cloudflared access login ${origin} failed`)
}

export interface LoginDependencies {
  readonly login?: (origin: string) => string
  readonly token?: (url: string) => string | undefined
  readonly fetch?: typeof fetch
  readonly log?: (line: string) => void
  readonly configPath?: string
  readonly installHelper?: (origin: string) => boolean
  /** Adds the project's Git remote for a host it was given, when the project has none; returns it. */
  readonly link?: (origin: string) => string | undefined
  /** The host the project's Git remotes point at. */
  readonly projectHost?: () => string | undefined
}

/** `ci login [url]`: remember the host, sign in to its Access app, verify. */
export const runLogin = async (args: ReadonlyArray<string>, deps: LoginDependencies = {}): Promise<void> => {
  const log = deps.log ?? console.log
  if (args.includes("--help") || args.includes("-h")) {
    log(`ci login [url]   Sign in to an Effect CI host protected by Cloudflare Access

The URL defaults to EFFECT_CI_REMOTE_URL (shell, .env, .env.local), then the host this
project's Git remotes point at, then the last login. Given one, a project without a
host gets it as its Git remote, cloudflare.
Uses \`cf access login\` (falls back to cloudflared). Agents can skip the browser by
setting CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET (an Access service token).`)
    return
  }
  const positional = args.filter(arg => !arg.startsWith("-"))
  if (positional.length > 1) throw new Error("Use ci login [url]")
  const configured = positional[0] ?? process.env.EFFECT_CI_REMOTE_URL ?? (deps.projectHost ?? (() => projectHost(process.cwd())))() ?? readUserConfig(deps.configPath).remoteUrl
  if (!configured) throw new Error("Use ci login https://your-effect-ci-host")
  const url = remoteOrigin(configured)
  const origin = new URL(url).origin
  const service = Boolean(process.env.CF_ACCESS_CLIENT_ID && process.env.CF_ACCESS_CLIENT_SECRET)

  const headers = new Headers()
  if (service) {
    headers.set("cf-access-client-id", process.env.CF_ACCESS_CLIENT_ID!)
    headers.set("cf-access-client-secret", process.env.CF_ACCESS_CLIENT_SECRET!)
    log(`Using the Access service token from CF_ACCESS_CLIENT_ID for ${origin}`)
  } else if (new URL(url).protocol === "https:") {
    const tool = (deps.login ?? accessLogin)(origin)
    const token = (deps.token ?? cachedAccessToken)(url)
    if (!token) throw new Error(`Signed in with ${tool}, but no Access token was found for ${origin}`)
    headers.set("cf-access-token", token)
  }

  // A non-Access host (API token, local dev) still answers /capabilities or 401s.
  const response = await (deps.fetch ?? fetch)(new URL("capabilities", url + "/"), {
    headers, redirect: "manual", signal: AbortSignal.timeout(15_000),
  }).catch((error: unknown) => {
    throw new Error(`Could not reach ${origin} (${error instanceof Error ? error.message : String(error)})`)
  })
  writeUserConfig({ remoteUrl: url }, deps.configPath)
  log(`Saved ${url} to ${deps.configPath ?? userConfigPath()}`)
  if (response.ok) {
    if ((deps.installHelper ?? installGitCredentialHelper)(origin))
      log(`git now signs in to ${origin} with effect-ci (credential.${origin}.helper)`)
    const added = positional[0] && deps.link?.(origin)
    if (added) log(`Added Git remote cloudflare → ${added}`)
    log(`Signed in to ${origin}. Next: git push (or ci push)`)
    return
  }
  throw new Error(response.status >= 300 && response.status < 400
    ? `${origin} redirected to a login page; the Access session or service token was not accepted`
    : `${origin} answered ${response.status}; check its Access policy${service ? " allows this service token" : ""}`)
}
