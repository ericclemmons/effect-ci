// CLI argument adapter only. Resource lifecycles live in the host stack (apps/effect-ci/infrastructure.ts).
import { existsSync, readFileSync } from "node:fs"
import { request as requestHttp } from "node:http"
import { request as requestHttps } from "node:https"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { createInterface } from "node:readline/promises"
import { parseArgs } from "node:util"
import type { HostSource } from "@effect-ci/app/host-source"
import { freshAccessToken, removeGitCredentialHelpers } from "./git-credential.ts"
import { readUserConfig, runLogin } from "./login.ts"
import type { HostProject } from "@effect-ci/app/host-project"
import { chooseHost, type HostChoice } from "./project-host.ts"
import { buildProjectImage, hostRepository, linkProject, pushUrl, unlinkProject } from "./push.ts"
import { cachedAccessToken } from "./remote-auth.ts"
import { budgetText, parseBudget, type HostBudget } from "./setup-budget.ts"

export const packagedSource = (from = fileURLToPath(import.meta.url)): HostSource | undefined => {
  for (let directory = dirname(from); directory !== dirname(directory); directory = dirname(directory)) {
    const path = join(directory, "package.json")
    if (!existsSync(path)) continue
    const manifest = JSON.parse(readFileSync(path, "utf8"))
    if (manifest.name === "effect-ci" && existsSync(join(directory, "host/index.js")))
      return { kind: "prebuilt", template: join(directory, "host"), cliVersion: manifest.version }
  }
}

type Ask = (question: string) => Promise<boolean>

const askInTerminal: Ask = async question => {
  const terminal = createInterface({ input: process.stdin, output: process.stderr })
  try { return /^y(es)?$/i.test((await terminal.question(`${question} [y/N] `)).trim()) } finally { terminal.close() }
}

export interface SetupDependencies {
  readonly deploy?: (source: HostSource, options: { plan: boolean; project: HostProject; budget?: number | "off" | undefined; ask?: Ask | undefined }) => Promise<unknown>
  /** A person is at the terminal (and not CI): only then does setup ask, or sign in. */
  readonly interactive?: boolean
  /** The existing Access session for the host, never prompting. */
  readonly accessToken?: (url: string) => string | undefined
  /** The host \`ci login\` remembered. */
  readonly configured?: () => string | undefined
  /** \`ci login <url>\`; the second argument signs in without a browser when the session is still valid. */
  readonly login?: (url: string, existingSession: boolean) => Promise<void>
  readonly log?: (line: string) => void
  /** The host to set up, given `--name`. */
  readonly host?: (asked: string | undefined) => HostChoice
  /** Adds the project's Git remote for its host; returns it when it wasn't there. */
  readonly link?: (hostOrigin: string) => string | undefined
  /** Has the host build the project's image, and follows it. */
  readonly projectImage?: (hostOrigin: string, log: (line: string) => void) => Promise<void>
  /** The host's Git URL for the project setup runs in, if it runs in one. */
  readonly pushUrl?: (hostOrigin: string) => string | undefined
  /** The project's name on that host; undefined outside a Git repository. */
  readonly repository?: (host: string) => string | undefined
  /** Resolves once the new host answers Git: workers.dev serves a new Worker's routes some seconds after deploy. */
  readonly ready?: (url: string) => Promise<void>
  /** Resolves once the new host sends a visitor to sign in, which `cf access login` needs. */
  readonly signInReady?: (url: string, log: (line: string) => void) => Promise<void>
  /** Reads the host's budget and what is used of it and, given one, sets it first. */
  readonly budget?: (host: string, budget?: number | "off", options?: { readonly plan?: boolean; readonly project?: HostProject }) => Promise<HostBudget>
}

/** A just-deployed Worker's workers.dev route answers 404 for a few seconds; Git reads that as
 * "repository not found". The host itself answers an anonymous Git request with 401. */
export const waitForGit = async (url: string, fetcher: typeof fetch = fetch, timeoutMs = 90_000, delayMs = 2000) => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const status = await fetcher(new URL("/git/setup-probe.git/info/refs?service=git-upload-pack", url), { redirect: "manual", signal: AbortSignal.timeout(10_000) })
      .then(response => response.status, () => 0)
    if (status !== 0 && status !== 404) return
    await new Promise(resolve => setTimeout(resolve, delayMs))
  }
  throw Error(`${url} is deployed but its Git route is not answering yet. Wait a minute, then push.`)
}

/** Whether a visitor is sent to the Access sign-in: what `cf access login` looks for too. On a new
 * connection each time, since Cloudflare's servers learn of a new Access application one by one. */
const asksToSignIn = (url: string) => new Promise<boolean>(resolve => {
  const request = (url.startsWith("https:") ? requestHttps : requestHttp)(url, { method: "HEAD", agent: false, signal: AbortSignal.timeout(5000) }, response => {
    response.resume()
    resolve((response.headers.location ?? "").includes("/cdn-cgi/access/login"))
  })
  request.on("error", () => resolve(false)).end()
})

/** One redirect is not enough: the deploy itself has seen one (AccessIssuer) and the sign-in still
 * reached a server that didn't know the application. So several connections at once must all get it. */
export const waitForSignIn = async (url: string, log: (line: string) => void, { timeoutMs = 60_000, delayMs = 1000, quietMs = 2000 } = {}) => {
  const started = Date.now(), { host } = new URL(url)
  const notice = setTimeout(() => log(`Waiting for ${host} to be ready…`), quietMs)
  try {
    while (!(await Promise.all(Array.from({ length: 5 }, () => asksToSignIn(url)))).every(Boolean)) {
      if (Date.now() - started + delayMs > timeoutMs) throw Error(`${host} doesn't ask for a sign-in yet`)
      await new Promise(resolve => setTimeout(resolve, delayMs))
    }
  } finally { clearTimeout(notice) }
}

const defaultLogin = (url: string, existingSession: boolean) =>
  runLogin([url], existingSession ? { login: () => "the existing Access session" } : {})

/** An empty one, such as an unset variable, must not become the default host. */
const hostNamed = (name: string | undefined) => {
  if (name !== undefined && !name.trim()) throw Error("--name needs a host name")
  return name ?? (process.env.EFFECT_CI_WORKER_NAME || undefined)
}

export const runInfrastructure = async (args: readonly string[], options: { source: HostSource | undefined; format: "text" | "json" }, deps: SetupDependencies = {}) => {
  const log = deps.log ?? console.log
  const { values } = parseArgs({ args: [...args], options: {
    name: { type: "string" }, email: { type: "string", multiple: true }, members: { type: "boolean" }, "no-members": { type: "boolean" }, "instance-type": { type: "string" },
    "max-runs": { type: "string" }, budget: { type: "string" }, image: { type: "string" }, remove: { type: "boolean" }, plan: { type: "boolean" },
    "deploy-from-main": { type: "boolean" }, "no-deploy-from-main": { type: "boolean" }, "allow-older": { type: "boolean" }, format: { type: "string" }, help: { type: "boolean", short: "h" },
  } })
  if (values.help) {
    log(`ci setup [--name <host>] [--email <address>] [--no-members] [--budget <dollars>] [--deploy-from-main] [--plan]
Deploy or update your project's Effect CI host on Cloudflare: the Worker, Workflows,
container and Access applications. No API tokens unless --deploy-from-main.

Prerequisite: cf auth login. Setup uses that login (or CLOUDFLARE_API_TOKEN),
which must be able to create API tokens (cf's default scopes can).
In a terminal, setup then signs you in to the host (ci login) unless your Access
session for it is still valid. Rerun ci setup to update the host: a setting you
don't pass stays as it is.

--name <host>            Host name. Default: the host your project is on, else
                         effect-ci-<project>. Use it to share one host
--members                Let in every member of the Cloudflare account, whatever their role
                         (on a new host: the default, with you)
--no-members             Let in only people named by email
--email <address>        Everyone else who may sign in (repeatable), such as contributors
                         outside the account
--instance-type <type>   Container size (default: back to the default size)
--max-runs <n>           Concurrent runs
--budget <dollars>       What this host's Containers may cost a month, or off. Pushes warn at 80%; at 100% new ones
                         are refused (a new host: 10). Alone, it changes only the budget
--image <reference>      Workspace image
--deploy-from-main       Deploy credentials for runs on main, in-run image builds and snapshot cleanup (adds two
                         user API tokens)
--no-deploy-from-main    Turn that off and delete the two tokens
--allow-older            Roll back: put this CLI's version on a host that runs a newer one
--plan                   Show the changes without deploying
--format=text|json       Output format

Deployment state is kept in ~/.config/effect-ci. Remove the host with ci teardown.`)
    return
  }
  if (values.remove) throw Error("setup --remove is no longer supported: run ci teardown")
  if (values.format && !["text", "json"].includes(values.format)) throw Error("Expected --format=text or --format=json")
  if (values["deploy-from-main"] && values["no-deploy-from-main"]) throw Error("Pass --deploy-from-main or --no-deploy-from-main, not both")
  if (!options.source) throw Error("No packaged host bundle; run deployment from apps/effect-ci or install effect-ci from npm")
  // An empty one, such as an unset variable, must not become a list of nobody or of someone else.
  if (values.email?.some(email => !email.trim())) throw Error("--email needs an address: it names who may sign in")
  if (values.members && values["no-members"]) throw Error("Pass --members or --no-members, not both")
  const members = values.members ? "1" : values["no-members"] ? "0" : undefined
  const budget = values.budget === undefined ? undefined : parseBudget(values.budget)
  const hostBudget = deps.budget ?? (async (...args) => (await import("@effect-ci/app/budget")).hostBudget(...args))
  const json = (values.format ?? options.format) === "json"
  const host = (deps.host ?? (asked => chooseHost(process.cwd(), asked)))(hostNamed(values.name))
  // Only the budget: nothing is deployed.
  if (budget !== undefined && Object.keys(values).every(flag => ["budget", "name", "plan", "format"].includes(flag))) {
    if (!host.asked && !host.origin) throw Error(`This project has no host yet: none of its Git remotes points at one. Nothing was changed.\nTo set one up: ci setup\nFor a host that is there: ci setup --name <host> --budget ${budget}`)
    const result = await hostBudget(host.name, budget, { plan: values.plan ?? false, project: host })
    if (json) return log(JSON.stringify({ ok: true, command: "setup", budget: result }))
    return log(`${budgetText(result)}\n${!result.changed ? "It already was: nothing" : values.plan ? "Planned: nothing" : "Nothing else"} was changed.`)
  }
  const settings = { EFFECT_CI_WORKER_NAME: host.name, EFFECT_CI_OPERATOR_EMAILS: values.email?.join(","),
    EFFECT_CI_MEMBERS: members,
    EFFECT_CI_OPERATORS_CHOSEN: [...(values.email ? ["emails"] : []), ...(members ? ["members"] : [])].join(",") || undefined,
    EFFECT_CI_INSTANCE_TYPE: values["instance-type"], EFFECT_CI_MAX_RUNS: values["max-runs"], EFFECT_CI_WORKSPACE_IMAGE: values.image,
    EFFECT_CI_DEPLOY_FROM_MAIN: values["deploy-from-main"] ? "1" : values["no-deploy-from-main"] ? "0" : undefined,
    EFFECT_CI_ALLOW_OLDER: values["allow-older"] ? "1" : undefined,
    // Whose images this update may remove.
    EFFECT_CI_HOST_REPOSITORY: process.env.EFFECT_CI_HOST_REPOSITORY || (deps.repository ?? (host => hostRepository(process.cwd(), host)))(host.name) }
  for (const [key, value] of Object.entries(settings)) if (value !== undefined) process.env[key] = value
  const deploy = deps.deploy ?? (async (source, flags) => (await import("@effect-ci/app/infrastructure")).deployHost(source, flags))
  const interactive = deps.interactive ?? (Boolean(process.stdin.isTTY && process.stdout.isTTY) && !process.env.CI)
  const result = await deploy(options.source, { plan: values.plan ?? false, project: host, budget, ask: interactive && !json ? askInTerminal : undefined }) as SetupResult
  if ("plan" in result) return log(json ? JSON.stringify({ ok: true, command: "setup", ...result }) : setupText(result))
  const added = (deps.link ?? (origin => linkProject(process.cwd(), origin)))(new URL(result.url).origin)
  await (deps.ready ?? waitForGit)(result.url)
  // Apart from the deploy, which brings only a new host's.
  const spending = await hostBudget(result.host, budget).catch((error: unknown) => {
    const reason = error instanceof Error ? error.message : String(error)
    if (budget !== undefined) throw Error(`The host is deployed, but its budget wasn't set: ${reason}`)
    console.error(`The host's budget couldn't be read: ${reason}`)
    return undefined
  })
  if (json) return log(JSON.stringify({ ok: true, command: "setup", ...result, ...(added ? { remote: added } : {}), githubActions: githubActionsSettings(result), ...(spending ? { budget: spending } : {}) }))
  const push = (deps.pushUrl ?? (host => pushUrl(process.cwd(), host)))(new URL(result.url).origin)
  const deployed = [...deployedText(result), ...(spending ? [budgetText(spending)] : []),
    ...(result.maxContainers ? [`Limit:  ${result.maxContainers} Containers at once. Each host has its own limit and budget.`] : []), ...(added ? [`Added Git remote cloudflare → ${added}`] : [])]
  if (!interactive) return log([...deployed, "", ...nextText(result, false, push)].join("\n"))
  log(deployed.join("\n"))
  const origin = new URL(result.url).origin
  const session = freshAccessToken((deps.accessToken ?? cachedAccessToken)(result.url))
  const remembered = (deps.configured ?? (() => readUserConfig().remoteUrl))()
  if (session && remembered !== undefined && new URL(remembered).origin === origin) log(`Already signed in to ${origin}.`)
  else {
    try {
      await (deps.signInReady ?? waitForSignIn)(origin, log)
      log(session ? `Checking your Access session for ${origin}…` : `Signing in to ${origin} (ci login)…`)
      await (deps.login ?? defaultLogin)(result.url, session)
    } catch (error) {
      throw new Error(`The host is deployed, but signing in failed: ${error instanceof Error ? error.message : String(error)}\nRun: ci login ${result.url}`)
    }
  }
  // The host is up and signed in: a project's image is only a shortcut, so its failure is reported, not thrown.
  // Not asked for when the host builds none: the deploy set this to what the host has.
  if (process.env.EFFECT_CI_DEPENDENCY_IMAGES !== "0") try { await (deps.projectImage ?? ((host, line) => buildProjectImage(process.cwd(), host, line)))(origin, log) }
  catch (error) { log(`The project's image was not built: ${error instanceof Error ? error.message : String(error)}`) }
  log(["", ...nextText(result, true, push)].join("\n"))
}

type SetupResult =
  | { readonly plan: ReadonlyArray<{ readonly action: string; readonly resource: string }> }
  | { readonly host: string; readonly url: string; readonly credentialsFile: string; readonly maxContainers?: number }

type Deployed = Extract<SetupResult, { readonly url: string }>

/** Where the GitHub Actions bridge (examples/github-actions-bridge) gets each value. Never the secret values. */
export const githubActionsSettings = (result: Deployed) => ({
  variables: { EFFECT_CI_REMOTE_URL: result.url },
  secrets: { CF_ACCESS_CLIENT_ID: result.credentialsFile, CF_ACCESS_CLIENT_SECRET: result.credentialsFile },
  commands: githubActionsCommands(result.url, result.credentialsFile),
})

const shellQuote = (value: string) => /^[\w@%+=:,./~-]+$/.test(value) ? value : `'${value.replaceAll("'", `'\\''`)}'`

/** Copies the host's values into the current GitHub repository. Each secret is read
 * from the credentials file in a subshell and travels through stdin: never argv,
 * output, or the person's shell. */
export const githubActionsCommands = (url: string, credentialsFile: string): ReadonlyArray<string> => [
  `gh variable set EFFECT_CI_REMOTE_URL --body ${shellQuote(url)}`,
  ...["CF_ACCESS_CLIENT_ID", "CF_ACCESS_CLIENT_SECRET"].map(name =>
    `(. ${shellQuote(credentialsFile)} && printf %s "$${name}") | gh secret set ${name}`),
]

const deployedText = (result: Deployed) => [`Effect CI host ${result.host} is deployed at ${result.url}`,
  `Agent token: ${result.credentialsFile}`]

const nextText = (result: Deployed, signedIn: boolean, push = `${result.url}/git/<repo>.git`) => [
  "Next:",
  ...(signedIn ? [] : [`  ci login ${result.url}`]),
  `  git push ${push} main    # or: ci push`,
  "",
  "GitHub Actions (examples/github-actions-bridge), in your repository:",
  `  EFFECT_CI_REMOTE_URL     variable  ${result.url}`,
  `  CF_ACCESS_CLIENT_ID      secret    from ${result.credentialsFile}`,
  `  CF_ACCESS_CLIENT_SECRET  secret    from ${result.credentialsFile}`,
  ...githubActionsCommands(result.url, result.credentialsFile).map(command => `  ${command}`),
]

/** What a person sees after `setup`: the plan's changes, or where the host is and what to run next. */
export const setupText = (result: SetupResult, push?: string): string => {
  if ("plan" in result) {
    const changes = result.plan.filter(step => step.action !== "noop")
    const unchanged = result.plan.length - changes.length
    return [changes.length ? "Planned changes:" : "No changes.",
      ...changes.map(step => `  ${step.action} ${step.resource}`),
      ...(changes.length && unchanged ? [`  (${unchanged} unchanged)`] : [])].join("\n")
  }
  return [...deployedText(result), "", ...nextText(result, false, push)].join("\n")
}

export interface TeardownDependencies {
  readonly host?: SetupDependencies["host"]
  readonly destroy?: (source: HostSource, options: { confirm: boolean; project: HostProject; apps?: "delete" | "keep" | undefined; shown?: ReadonlyArray<string> | undefined }) => Promise<TeardownResult>
  /** A person is at the terminal (and not CI): only then does teardown ask. */
  readonly interactive?: boolean
  readonly ask?: Ask
  /** Removes the host's git credential helpers; returns the config keys removed. */
  readonly removeHelpers?: (host: string) => ReadonlyArray<string>
  /** Removes the project's Git remote for the host at `url`; false when it had none. */
  readonly unlink?: (url: string) => boolean
  readonly log?: (line: string) => void
}

export interface TeardownResult {
  readonly host: string
  readonly url?: string
  /** The projects that pushed to it; undefined when they couldn't be read. */
  readonly projects?: ReadonlyArray<string> | undefined
  /** Nothing of the host is left in the account. */
  readonly removed: boolean
  /** Something was deleted. */
  readonly deleted?: boolean
  /** Why it couldn't go on. */
  readonly stopped?: string
  /** Another run goes on with what is left. */
  readonly again?: boolean
  /** Where the host's pushed repositories live; teardown keeps them. */
  readonly artifactsNamespace?: string
  readonly plan: ReadonlyArray<{ readonly action: string; readonly resource: string }>
  /** The live sites the host's runs deployed; only `proven` ones can be deleted. */
  readonly apps?: ReadonlyArray<{ readonly name: string; readonly proven: boolean; readonly why?: string; readonly durableObjects: number }>
  readonly appsDeleted?: ReadonlyArray<string>
  /** Asked to delete, and left live: why. */
  readonly appsLeft?: ReadonlyArray<{ readonly name: string; readonly why: string }>
  readonly appsChoice?: "delete" | "keep"
  /** What Cloudflare still has by the host's names after it, or would have; `still`: what that can do or cost. */
  readonly left?: ReadonlyArray<{ readonly what: string; readonly still: string }>
}

/** `ci teardown`: list what setup created for the host; delete it only with --yes. */
export const runTeardown = async (args: readonly string[], options: { source: HostSource | undefined; format: "text" | "json" }, deps: TeardownDependencies = {}) => {
  const log = deps.log ?? console.log
  const { values } = parseArgs({ args: [...args], options: {
    name: { type: "string" }, yes: { type: "boolean" }, apps: { type: "boolean" }, "keep-apps": { type: "boolean" }, format: { type: "string" }, help: { type: "boolean", short: "h" },
  } })
  if (values.help) {
    log(`ci teardown [--name <host>] [--yes [--apps | --keep-apps]]
List what ci setup created for the host on Cloudflare: the Worker, its Durable
Objects and Containers, Workflows, Access applications, service token, API tokens
and the task cache bucket. Nothing is deleted without --yes.

--name <host>            Host name. Default: your project's own, effect-ci-<project>.
                         Needed for a host with other projects on it
--yes                    Delete them
--apps                   With --yes: delete the live sites the host's runs deployed too
--keep-apps              With --yes: keep them live
--format=text|json       Output format

At a terminal, ci teardown alone lists, then asks about the host and its live sites.
Kept: Artifacts repositories (your pushed code), and any Worker the host didn't deploy itself.
A live site is read again right before its delete; one another Worker still uses is left, with why.
A host set up again under the same name finds the live sites the last one left, and asks about them too.
The project's Git remote for the host goes too.`)
    return
  }
  if (values.format && !["text", "json"].includes(values.format)) throw Error("Expected --format=text or --format=json")
  if (!options.source) throw Error("No packaged host bundle; run teardown from apps/effect-ci or install effect-ci from npm")
  const host = (deps.host ?? (asked => chooseHost(process.cwd(), asked)))(hostNamed(values.name))
  process.env.EFFECT_CI_WORKER_NAME = host.name
  const destroy = deps.destroy ?? (async (source, flags) => (await import("@effect-ci/app/infrastructure")).destroyHost(source, flags) as Promise<TeardownResult>)
  if (values.apps && values["keep-apps"]) throw Error("Choose one: --apps or --keep-apps")
  const json = (values.format ?? options.format) === "json"
  let apps: "delete" | "keep" | undefined = values.apps ? "delete" : values["keep-apps"] ? "keep" : undefined, confirm = values.yes ?? false
  let shown: ReadonlyArray<string> | undefined
  const interactive = deps.interactive ?? (Boolean(process.stdin.isTTY && process.stdout.isTTY) && !process.env.CI)
  if (!confirm && interactive && !json) {
    // A person: show it all, then ask. A live site is kept unless they say otherwise.
    const listing = await destroy(options.source, { confirm: false, project: host })
    log(teardownText(listing, { asking: true }))
    if (!listing.plan.length) return
    const ask = deps.ask ?? askInTerminal
    if (!await ask(`Delete host ${listing.host}?`)) return log("Nothing was deleted.")
    const proven = (listing.apps ?? []).filter(app => app.proven)
    apps ??= proven.length ? await ask(`Delete ${proven.length === 1 ? "this live site" : "these live sites"} too (${proven.map(({ name }) => name).join(", ")})?`) ? "delete" : "keep" : undefined
    // Only the sites they saw: one a run deploys meanwhile stays.
    shown = proven.map(({ name }) => name)
    confirm = true
  }
  const result = await destroy(options.source, { confirm, project: host, ...apps ? { apps } : {}, ...shown ? { shown } : {} })
  // ci login / ci push point git at the host for its workers.dev origin: nothing answers there now.
  if (result.removed || result.deleted && !result.left?.some(({ what }) => what.startsWith("Worker "))) {
    for (const key of (deps.removeHelpers ?? removeGitCredentialHelpers)(result.host)) log(`Removed git ${key}`)
    if (result.url && (deps.unlink ?? (url => unlinkProject(process.cwd(), url)))(result.url)) log("Removed Git remote cloudflare")
  }
  const done = result.removed || !result.deleted
  if (!done) process.exitCode = 1
  if (json) return log(JSON.stringify({ ok: done, command: "teardown", ...result }))
  log(teardownText(result))
}

const teardownCommand = (host: string) =>
  `${process.env.EFFECT_CI_STATE_STORE === "cloudflare" ? "EFFECT_CI_STATE_STORE=cloudflare " : ""}` +
  `ci teardown --name ${host} --yes`

/** The live sites block: deletable ones, and the ones only named. */
const appsText = (result: TeardownResult): ReadonlyArray<string> => {
  const apps = result.apps ?? [], proven = apps.filter(app => app.proven), named = apps.filter(app => !app.proven)
  if (!apps.length) return []
  const lines = (list: typeof apps) => list.map(({ name, durableObjects, why }) => `  ${name}${durableObjects ? ` (its ${durableObjects} Durable Object ${durableObjects === 1 ? "class" : "classes"} and all their data go with it)` : ""}${why ? `: ${why}` : ""}`)
  const asked = result.appsChoice === "delete" && result.deleted
  return ["", ...asked ? [...result.appsDeleted?.length ? [`Deleted the live sites host ${result.host} deployed:`, ...result.appsDeleted.map(name => `  ${name}`)] : [],
      ...result.appsLeft?.length ? ["Left live:", ...result.appsLeft.map(({ name, why }) => `  ${name}: ${why}`)] : []]
      : proven.length ? [result.appsChoice === "keep" || result.deleted ? `Kept live, deployed by host ${result.host}:` : `Live sites host ${result.host} deployed (asked separately, kept unless you say so):`, ...lines(proven)] : [],
    ...proven.length && !asked ? ["  Databases, KV namespaces and R2 buckets they use aren't touched either way."] : [],
    ...named.length ? ["Kept, not proven to be the host's (delete by hand if you know they are):", ...lines(named)] : []]
}

export const teardownText = (result: TeardownResult, options: { asking?: boolean } = {}): string => {
  const left = (result.left ?? []).map(({ what, still }) => `  ${what}: ${still}`)
  const byHand = "Teardown can't tell whose these are. Delete by hand what you know is the host's."
  if (!result.plan.length && !result.deleted) return [`Nothing recorded for host ${result.host} in ${process.env.EFFECT_CI_STATE_STORE === "cloudflare" ? "the account's State Store" : "~/.config/effect-ci (a host deployed with EFFECT_CI_STATE_STORE=cloudflare keeps its record in the account)"}.`,
    ...(left.length ? ["Still in the account, by its names:", ...left, byHand] : [])].join("\n")
  const steps = result.plan.map(step => `  ${step.action} ${step.resource}`)
  return [...(result.removed ? [`Removed host ${result.host}:`, ...steps]
    : result.deleted ? [`Host ${result.host} is not all gone.${left.length ? " Still in the account:" : ""}`, ...left, ...(result.stopped ? [`It stopped: ${result.stopped}`] : []),
      ...(result.again ? ["Go on with it:", `  ${teardownCommand(result.host)}`] : [byHand])]
    : [...(result.projects?.length ? ["These projects lose their host:", ...result.projects.map(name => `  ${name}`)] : result.projects ? [] : ["Which projects are on it couldn't be read."]), `Host ${result.host} would remove:`, ...steps]),
    "",
    ...(result.artifactsNamespace ? [`Kept: Artifacts repositories (your pushed code) in namespace ${result.artifactsNamespace}. To delete them too:`,
      `  cf artifacts namespaces repos list --namespace ${result.artifactsNamespace}`,
      `  cf artifacts namespaces repos delete <repo> --namespace ${result.artifactsNamespace} --force    # each repo`,
      `Keep the namespace itself: Artifacts never reactivates a deleted one, so a host set up again under this name could not receive pushes.`] : ["Kept: Artifacts repositories (your pushed code)."]),
    ...appsText(result),
    ...(result.deleted ? [] : [...(left.length ? ["These have the host's name too, and stay:", ...left, byHand] : []),
      ...(result.removed || options.asking ? [] : ["", "Delete them:", `  ${teardownCommand(result.host)}${(result.apps ?? []).some(app => app.proven) ? " --apps   # or --keep-apps" : ""}`])])].join("\n")
}
