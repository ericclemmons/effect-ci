// `ci connect github`: your GitHub repositories push to your host. GitHub gives one App one webhook address, so each host has
// its own App, made from a manifest with one click: the key goes from GitHub to this process to the host's Worker secret, and
// nowhere else. Then you pick the repositories. Each push to them runs on the host, and its result shows on the commit.
import { spawn } from "node:child_process"
import { createSign, randomBytes } from "node:crypto"
import { createServer } from "node:http"
import { parseArgs } from "node:util"
import type { ConnectedHost } from "@effect-ci/app/github-connect"
import { chooseHost, type HostChoice } from "./project-host.ts"

const help = `ci connect github                Connect GitHub repositories to your host: each push runs there
                                 and its result shows on the commit as "Effect CI"

The first time, your browser makes the host's own GitHub App (one click), then you pick repositories.
After that, it opens the repository picker.

--name <host>            The Effect CI host. Default: the one your project is on
--org <org>              Make the App in a GitHub organization you own, instead of your account
--format=text|json       Output format`

export interface ConnectDependencies {
  readonly host?: (asked: string | undefined) => HostChoice
  readonly connected?: (host: string, project: HostChoice) => Promise<ConnectedHost>
  readonly open?: (url: string) => void
  readonly log?: (line: string) => void
  readonly fetch?: typeof fetch
}

const openUrl = (url: string) => {
  const child = spawn(process.platform === "darwin" ? "open" : process.platform === "win32" ? "explorer" : "xdg-open", [url], { stdio: "ignore", detached: true })
  child.on("error", () => {})
  child.unref()
}

const escape = (value: string) => value.replace(/[&<>"']/g, character => `&#${character.charCodeAt(0)};`)
const github = { accept: "application/vnd.github+json", "user-agent": "effect-ci", "x-github-api-version": "2022-11-28" }

/** What GitHub makes the App from: private, only pushes, only reads code and writes commit statuses. */
export const manifest = (host: string, origin: string, redirect: string) => ({
  // GitHub names are unique and at most 34 characters: GitHub asks for another if this one is taken.
  name: `Effect CI ${host.replace(/^effect-ci-/, "")}`.slice(0, 34),
  url: origin,
  hook_attributes: { url: `${origin}/events/github/webhook`, active: true },
  redirect_url: redirect,
  public: false,
  default_permissions: { contents: "read", statuses: "write", metadata: "read" },
  default_events: ["push"],
})

const appJwt = (id: number, privateKey: string) => {
  const part = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url")
  const now = Math.floor(Date.now() / 1000), body = `${part({ alg: "RS256", typ: "JWT" })}.${part({ iat: now - 60, exp: now + 540, iss: id })}`
  return `${body}.${createSign("RSA-SHA256").update(body).sign(privateKey).toString("base64url")}`
}

interface MadeApp { readonly id: number; readonly slug: string; readonly pem: string; readonly webhook_secret: string; readonly html_url: string; readonly owner?: { readonly login?: string } }

/** The manifest flow, served on 127.0.0.1: the browser posts the manifest to GitHub, GitHub sends it back here with a code,
 * and the code becomes the App. The browser then goes on to pick repositories. */
const makeApp = (host: string, connected: ConnectedHost, org: string | undefined, open: (url: string) => void, log: (line: string) => void, call: typeof fetch) =>
  new Promise<MadeApp>((resolve, reject) => {
    const state = randomBytes(16).toString("hex")
    const server = createServer(async (request, response) => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1")
      const address = `http://127.0.0.1:${(server.address() as { port: number }).port}`
      if (url.pathname === "/") {
        const target = `https://github.com/${org ? `organizations/${encodeURIComponent(org)}/` : ""}settings/apps/new?state=${state}`
        response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(`<!doctype html><title>Effect CI</title>
<form method="post" action="${escape(target)}"><input type="hidden" name="manifest" value="${escape(JSON.stringify(manifest(host, connected.origin, `${address}/created`)))}">
<p>Making ${escape(host)}'s GitHub App…</p><button>Continue to GitHub</button></form><script>document.forms[0].submit()</script>`)
        return
      }
      if (url.pathname !== "/created") return void response.writeHead(404).end()
      const code = url.searchParams.get("code")
      if (url.searchParams.get("state") !== state || !code || !/^[\w-]+$/.test(code)) return void response.writeHead(400).end("This isn't the App this terminal asked for. Run ci connect github again.")
      try {
        const made = await call(`https://api.github.com/app-manifests/${code}/conversions`, { method: "POST", headers: github })
        if (!made.ok) throw Error(`GitHub didn't make the App (HTTP ${made.status})`)
        const app = await made.json() as MadeApp
        await connected.write({ id: app.id, slug: app.slug, privateKey: app.pem, webhookSecret: app.webhook_secret })
        log(`✓ Made ${app.html_url}, and stored it on ${host}`)
        response.writeHead(302, { location: `https://github.com/apps/${app.slug}/installations/new` }).end()
        resolve(app)
      } catch (error) {
        response.writeHead(500, { "content-type": "text/plain" }).end(`${String(error)}\nNothing was stored. Run ci connect github again.`)
        reject(error)
      } finally { server.close() }
    })
    server.listen(0, "127.0.0.1", () => {
      const address = `http://127.0.0.1:${(server.address() as { port: number }).port}/`
      log(`Your browser makes ${host}'s GitHub App. If it didn't open: ${address}`)
      open(address)
    })
    setTimeout(() => { server.close(); reject(Error("No App was made in 10 minutes. Nothing was stored. Run ci connect github again.")) }, 600_000).unref()
  })

/** Waits for the App's first installation, then says which repositories it has. This only asks GitHub from your machine. */
const installedRepositories = async (app: MadeApp, call: typeof fetch): Promise<ReadonlyArray<string>> => {
  const until = Date.now() + 600_000
  while (Date.now() < until) {
    const listed = await call("https://api.github.com/app/installations", { headers: { ...github, authorization: `Bearer ${appJwt(app.id, app.pem)}` } })
    const [installation] = listed.ok ? await listed.json() as ReadonlyArray<{ id: number }> : []
    if (installation) {
      const minted = await call(`https://api.github.com/app/installations/${installation.id}/access_tokens`,
        { method: "POST", headers: { ...github, authorization: `Bearer ${appJwt(app.id, app.pem)}` } })
      const { token } = await minted.json() as { token: string }
      const repositories = await call("https://api.github.com/installation/repositories?per_page=100", { headers: { ...github, authorization: `Bearer ${token}` } })
      return ((await repositories.json() as { repositories?: ReadonlyArray<{ full_name: string }> }).repositories ?? []).map(({ full_name }) => full_name)
    }
    await new Promise(resolve => setTimeout(resolve, 2000))
  }
  throw Error(`The App was made but isn't installed on any repository yet. Pick them at https://github.com/apps/${app.slug}/installations/new`)
}

export const runConnect = async (args: ReadonlyArray<string>, format: "text" | "json", deps: ConnectDependencies = {}): Promise<void> => {
  const { values, positionals } = parseArgs({ args: [...args], allowPositionals: true, options: {
    name: { type: "string" }, org: { type: "string" }, format: { type: "string" }, help: { type: "boolean", short: "h" } } })
  const log = deps.log ?? console.log
  if (values.help) return log(help)
  if (positionals[0] !== "github" || positionals.length > 1) throw Error(`ci connect has github.\n\n${help}`)
  const json = (values.format ?? format) === "json", say = (line: string) => json ? console.error(line) : log(line)
  const project = (deps.host ?? (asked => chooseHost(process.cwd(), asked)))(values.name ?? (process.env.EFFECT_CI_WORKER_NAME || undefined))
  if (!project.asked && !project.origin) throw Error("This project has no host yet: none of its Git remotes points at one. Nothing was changed.\nTo set one up: ci setup\nFor a host that is there, add --name <host>.")
  const connected = await (deps.connected ?? (async (host, project) => (await import("@effect-ci/app/github-connect")).connectedHost(host, project)))(project.name, project)
  const open = deps.open ?? openUrl, call = deps.fetch ?? fetch
  if (connected.connected) {
    const picker = `${connected.origin}/github/install`
    say(`${project.name} has its GitHub App. Pick repositories in your browser: ${picker}`)
    open(picker)
    if (json) log(JSON.stringify({ ok: true, command: "connect", host: project.name, picker }))
    return
  }
  const app = await makeApp(project.name, connected, values.org, open, say, call)
  say("Pick the repositories in your browser…")
  const repositories = await installedRepositories(app, call)
  if (json) return log(JSON.stringify({ ok: true, command: "connect", host: project.name, app: app.html_url, repositories }))
  log([`✓ Connected ${repositories.join(", ") || "no repositories yet"} to ${connected.origin}`,
    `Push to GitHub as usual: each push runs on ${project.name}, and its result shows on the commit as "Effect CI".`,
    `More repositories later: ci connect github`].join("\n"))
}
