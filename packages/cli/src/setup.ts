// `effect-ci setup`: deploy (or update) a self-hosted Effect CI host to your
// Cloudflare account, and lock it behind Cloudflare Access. `--remove` deletes it.
//
// Idempotent. Each step is a plain `cf` command, echoed (to stderr) before it runs:
//   1. cf deploy --prebuilt                        (Worker, Workflows, container app)
//   2. cf zero-trust access service-tokens create  (once; secret saved to a private file)
//   3. cf zero-trust access applications create|update  (worker destination: every hostname)
//   4. cf workers secrets update EFFECT_CI_ACCESS_AUD   (the Worker only trusts this app)
//   5. cf workers secrets update EFFECT_CI_RECEIPT_KEY  (once: the key that signs check receipts)
//   6. cf workers secrets update EFFECT_CI_RECEIPT_IDENTITIES  (who may submit check evidence)
//   7. deploy credentials (default when the `effect-ci-tokens` cf profile exists):
//      cf user tokens create|roll + cf workers secrets update CLOUDFLARE_TOKEN_ISSUER.
//      Runs on main then get a 30-minute Workers Scripts Write token for `cf deploy`.
// Token values are never printed.
//
// The npm package ships the host's prebuilt Worker bundle (`host/`, built from
// apps/effect-ci by packages/effect-ci/build.ts). Setup writes the Build Output
// config for your settings next to a copy of it and runs `cf deploy --prebuilt`.
// In this repository, apps/effect-ci/deploy.ts runs the same steps but builds
// from source with `cf deploy`.
import { execFileSync, spawn } from "node:child_process"
import { generateKeyPairSync } from "node:crypto"
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { parseArgs, parseEnv } from "node:util"
import { hostProfile, instanceTypes, type StandaloneProfile } from "../../../apps/effect-ci/host-profile.ts"

export type SetupSource =
  /** The npm package: a prebuilt Build Output template (`host/` in the package). */
  | { readonly kind: "prebuilt"; readonly template: string; readonly cliVersion: string }
  /** This repository: `cf deploy` builds apps/effect-ci from source. */
  | { readonly kind: "source"; readonly app: string }

const usage = `effect-ci setup [options]   Deploy (or update) your Effect CI host on Cloudflare
effect-ci setup --remove    Delete the host and everything setup created

Prerequisite: cf auth login (the Cloudflare CLI: npm i -g cf)

Options:
  --name <worker>          Worker name (default effect-ci, or EFFECT_CI_WORKER_NAME)
  --instance-type <type>   Container size per run: ${instanceTypes.join(", ")} (default standard-2)
  --max-runs <n>           Concurrent runs, each one container (default 2)
  --image <reference>      Your own workspace image in your account's registry
                           (default: the managed cloudflare/debian-trixie image)
  --email <address>        Who may sign in (repeatable; default: your cf login email)
  --deploy-credentials     Require deploy credentials for runs on main (fails without
                           the effect-ci-tokens cf profile)
  --no-deploy-credentials  Skip them. By default they are added when that profile exists.
  --remove                 Delete the host: Workflows, container app, Worker, Access app,
                           service token, API tokens, Artifacts repos and the local env file
  --format=text|json       Output (default: json for a detected agent, text otherwise)

Settings also read EFFECT_CI_WORKER_NAME, EFFECT_CI_INSTANCE_TYPE, EFFECT_CI_MAX_RUNS,
EFFECT_CI_WORKSPACE_IMAGE, EFFECT_CI_DEPLOY_REFS and CLOUDFLARE_ACCOUNT_ID.
Rerun setup with the same name to update the host. Run it as pnpx effect-ci@latest setup:
without @latest, pnpx reuses a copy it cached up to a day ago.`

const configDirectory = () => join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "effect-ci")

/** The npm package root (with `host/`), found from the running CLI. */
export const packagedSource = (from: string = fileURLToPath(import.meta.url)): SetupSource | undefined => {
  for (let directory = dirname(from); directory !== dirname(directory); directory = dirname(directory)) {
    const manifest = join(directory, "package.json")
    if (!existsSync(manifest)) continue
    const { name, version } = JSON.parse(readFileSync(manifest, "utf8")) as { name?: string; version?: string }
    if (name !== "effect-ci") continue
    const template = join(directory, "host")
    return existsSync(join(template, "workers", "default", "worker.config.json")) && version
      ? { kind: "prebuilt", template, cliVersion: version } : undefined
  }
  return undefined
}

type Env = Record<string, { type: string; [key: string]: unknown }>
type WorkerConfig = { name: string; env: Env; exports: Record<string, Record<string, any>>; [key: string]: unknown }

/**
 * The Build Output that `cf build` of apps/effect-ci/cloudflare.config.ts produces
 * for this profile, made from the packaged template. Only names and text bindings
 * differ between hosts; the bundle is the same.
 */
export const renderBuildOutput = (template: string, out: string, profile: StandaloneProfile,
  options: { readonly cliVersion: string; readonly accountId?: string }): void => {
  const config = JSON.parse(readFileSync(join(template, "workers", "default", "worker.config.json"), "utf8")) as WorkerConfig
  const known = ["EFFECT_CI_PROJECT_ROOT", "EFFECT_CI_INSTANCE_TYPE", "EFFECT_CI_CLI_VERSION", "EFFECT_CI_WORKSPACE_IMAGE",
    "ARTIFACTS", "EFFECT_CI_ARTIFACTS_NAMESPACE", "EFFECT_CI_DEPLOY_REFS"]
  const exports = ["GitCheckoutOutbound", "WorkspaceContainer", "CheckReceipts", "EffectCIWorkflow", "ArtifactsPushWorkflow"]
  if (Object.keys(config.env).sort().join() !== [...known].sort().join() || Object.keys(config.exports).sort().join() !== [...exports].sort().join())
    throw Error("This effect-ci package's host template does not match its setup code. Reinstall effect-ci.")
  const text = (value: string) => ({ type: "text", value })
  const container = `${profile.name}-workspace`
  const worker: WorkerConfig = {
    ...config,
    name: profile.name,
    env: {
      EFFECT_CI_PROJECT_ROOT: text(profile.root),
      EFFECT_CI_INSTANCE_TYPE: text(profile.instance),
      EFFECT_CI_CLI_VERSION: text(options.cliVersion),
      EFFECT_CI_WORKSPACE_IMAGE: text(profile.image ? "workspace" : "cloudflare/debian-trixie"),
      ARTIFACTS: { type: "artifacts", namespace: profile.artifactsNamespace },
      EFFECT_CI_ARTIFACTS_NAMESPACE: text(profile.artifactsNamespace),
      EFFECT_CI_DEPLOY_REFS: text(profile.deployRefs),
      ...(options.accountId ? { EFFECT_CI_DEPLOY_ACCOUNT_ID: text(options.accountId) } : {}),
    },
    exports: {
      ...config.exports,
      WorkspaceContainer: { ...config.exports.WorkspaceContainer, container },
      EffectCIWorkflow: { ...config.exports.EffectCIWorkflow, name: profile.name, concurrency: { limit: profile.maxRuns } },
      ArtifactsPushWorkflow: { ...config.exports.ArtifactsPushWorkflow, name: `${profile.name}-push`,
        events: [{ type: "cf.artifacts.repo.pushed", filter: { namespace: profile.artifactsNamespace } }] },
    },
  }
  rmSync(out, { recursive: true, force: true })
  mkdirSync(join(out, "workers", "default"), { recursive: true })
  cpSync(join(template, "config.json"), join(out, "config.json"))
  cpSync(join(template, "workers", "default", "bundle"), join(out, "workers", "default", "bundle"), { recursive: true })
  writeFileSync(join(out, "workers", "default", "worker.config.json"), JSON.stringify(worker))
  mkdirSync(join(out, "containers", container), { recursive: true })
  writeFileSync(join(out, "containers", container, "container.config.json"), JSON.stringify({
    name: container, schedulingPolicy: "durable-object",
    ...(profile.image ? { images: { workspace: { reference: profile.image } } } : {}),
  }))
}

const parse = (args: ReadonlyArray<string>) => {
  try {
    return parseArgs({ args: [...args], options: {
      name: { type: "string" }, "instance-type": { type: "string" }, "max-runs": { type: "string" },
      image: { type: "string" }, email: { type: "string", multiple: true },
      "deploy-credentials": { type: "boolean" }, "no-deploy-credentials": { type: "boolean" },
      remove: { type: "boolean" }, "skip-deploy": { type: "boolean" }, format: { type: "string" },
      help: { type: "boolean", short: "h" },
    } }).values
  } catch (error) {
    throw Object.assign(new Error(`${(error as Error).message}\n\n${usage}`), { usage: true })
  }
}

/** `effect-ci setup`, and apps/effect-ci/deploy.ts in this repository. */
export const runSetup = async (args: ReadonlyArray<string>, options: {
  readonly source: SetupSource | undefined
  readonly format: "text" | "json"
}): Promise<void> => {
  const values = parse(args)
  if (values.help) { console.log(usage); return }
  const format = values.format === "json" || values.format === "text" ? values.format : options.format
  if (values.format && values.format !== format) throw Error("effect-ci setup supports --format=text or --format=json")
  if (values["deploy-credentials"] && values["no-deploy-credentials"]) throw Error("Pass --deploy-credentials or --no-deploy-credentials, not both")

  // Flags win over the environment; both feed the same host profile.
  const settings: Record<string, string | undefined> = { ...process.env, EFFECT_CI_PROFILE: "standalone" }
  if (values.name) settings.EFFECT_CI_WORKER_NAME = values.name
  if (values["instance-type"]) settings.EFFECT_CI_INSTANCE_TYPE = values["instance-type"]
  if (values["max-runs"]) settings.EFFECT_CI_MAX_RUNS = values["max-runs"]
  if (values.image) settings.EFFECT_CI_WORKSPACE_IMAGE = values.image
  const profile = hostProfile(settings)
  if (profile.profile !== "standalone") throw Error("effect-ci setup deploys the standalone host")
  if (profile.dockerfile && options.source?.kind !== "source")
    throw Error("EFFECT_CI_DOCKERFILE needs the repository (cd apps/effect-ci && pnpm run deploy). Build and push the image yourself, then pass --image <reference>.")
  const { name } = profile

  const log = (line: string) => process.stderr.write(line + "\n")
  const show = (args: ReadonlyArray<string>) =>
    log(`\n$ cf ${args.map(arg => /^[\w@.:/=-]+$/.test(arg) ? arg : `'${arg.length > 120 ? arg.slice(0, 117) + "…" : arg}'`).join(" ")}`)
  const cwd = options.source?.kind === "source" ? options.source.app : tmpdir()
  /** JSON-returning cf command. Never echo secret-bearing output. */
  const cf = <T>(args: ReadonlyArray<string>, opts: { quiet?: boolean } = {}): T => {
    if (!opts.quiet) show(args)
    let output: string
    try {
      output = execFileSync("cf", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 16 * 1024 * 1024 })
    } catch (error) {
      const { code, stderr, stdout } = error as { code?: string; stderr?: string; stdout?: string }
      if (code === "ENOENT") throw Error("Install the Cloudflare CLI first: npm i -g cf, then cf auth login")
      throw Error(`cf ${args.slice(0, 4).join(" ")} failed: ${(stderr || stdout || "").trim().split("\n").filter(Boolean).slice(-3).join(" ").slice(0, 500)}`)
    }
    return (output.trim() ? JSON.parse(output) : undefined) as T
  }

  // 0. Who and where.
  const whoami = cf<{ authenticated: boolean; email?: string; accounts?: ReadonlyArray<{ id: string; name: string }> }>(["auth", "whoami"], { quiet: true })
  if (!whoami.authenticated) throw Error("Run `cf auth login` first.")
  const accounts = whoami.accounts ?? []
  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID ?? (accounts.length === 1 ? accounts[0]!.id : undefined)
  if (!accountId) throw Error(`Several accounts are available. Set CLOUDFLARE_ACCOUNT_ID to one of: ${accounts.map(a => `${a.id} (${a.name})`).join(", ")}`)
  process.env.CLOUDFLARE_ACCOUNT_ID = accountId
  const credentials = join(configDirectory(), `${name}.env`)
  const tokenProfile = process.env.EFFECT_CI_TOKEN_PROFILE || "effect-ci-tokens"
  const authorize = `cf auth create ${tokenProfile} --scopes user-api-tokens.write user:read account:read`
  const profiles = cf<ReadonlyArray<{ name: string }>>(["auth", "list"], { quiet: true })
  const hasTokenProfile = profiles.some(entry => entry.name === tokenProfile)
  const tokenName = `${name}-agents`
  type UserToken = { id: string; name: string; value?: string; expires_on?: string }

  if (values.remove) {
    const removed: Array<{ resource: string; name: string; result: "deleted" | "absent" | "failed"; error?: string }> = []
    const attempt = (resource: string, label: string, args: ReadonlyArray<string>) => {
      try { cf(args); removed.push({ resource, name: label, result: "deleted" }) }
      catch (error) {
        const message = (error as Error).message
        const absent = /not.?found|does not exist|no such|404|10007|could not find/i.test(message)
        removed.push({ resource, name: label, result: absent ? "absent" : "failed", ...(absent ? {} : { error: message }) })
        if (!absent) log(message)
      }
    }
    const list = <T>(args: ReadonlyArray<string>): ReadonlyArray<T> => { try { return cf<ReadonlyArray<T>>(args) ?? [] } catch (error) { log((error as Error).message); return [] } }
    // Deleting the Worker leaves its Workflows and container app behind: delete them first.
    attempt("workflow", name, ["workflows", "delete", name, "--force"])
    attempt("workflow", `${name}-push`, ["workflows", "delete", `${name}-push`, "--force"])
    for (const app of list<{ id: string; name: string }>(["containers", "applications", "list", "--name", `${name}-workspace`]).filter(app => app.name === `${name}-workspace`))
      attempt("container application", `${app.name} (${app.id})`, ["containers", "applications", "delete", app.id, "--force"])
    attempt("worker", name, ["workers", "delete", name, "--force"])
    for (const app of list<{ id: string; name: string }>(["zero-trust", "access", "applications", "list", "--name", name, "--exact"]).filter(app => app.name === name))
      attempt("access application", `${app.name} (${app.id})`, ["zero-trust", "access", "applications", "delete", app.id, "--force"])
    for (const token of list<{ id: string; name: string }>(["zero-trust", "access", "service-tokens", "list", "--name", tokenName]).filter(token => token.name === tokenName))
      attempt("access service token", `${token.name} (${token.id})`, ["zero-trust", "access", "service-tokens", "delete", token.id, "--force"])
    if (hasTokenProfile) {
      // This host's issuer or deploy token, and any expired per-run token a crashed run left behind.
      for (const token of list<UserToken>(["--profile", tokenProfile, "user", "tokens", "list"]).filter(token =>
        token.name === `effect-ci ${name} issuer` || token.name === `effect-ci ${name} deploy` ||
        (token.name.startsWith("effect-ci run ") && token.expires_on && Date.parse(token.expires_on) < Date.now())))
        attempt("api token", `${token.name} (${token.id})`, ["--profile", tokenProfile, "user", "tokens", "delete", token.id, "--force"])
    }
    const namespace = profile.artifactsNamespace
    for (let page = 0; page < 20; page++) {
      const repos = list<{ name: string }>(["artifacts", "namespaces", "repos", "list", "--namespace", namespace, "--limit", "100"])
      if (!repos.length) break
      const before = removed.length
      for (const repo of repos) attempt("artifacts repository", `${namespace}/${repo.name}`, ["artifacts", "namespaces", "repos", "delete", repo.name, "--namespace", namespace, "--force"])
      if (removed.slice(before).some(entry => entry.result !== "deleted")) break
    }
    attempt("artifacts namespace", namespace, ["artifacts", "namespaces", "delete", namespace, "--force"])
    if (existsSync(credentials)) { rmSync(credentials); removed.push({ resource: "local file", name: credentials, result: "deleted" }) }
    const failed = removed.filter(entry => entry.result === "failed")
    if (format === "json") console.log(JSON.stringify({ schemaVersion: 1, ok: !failed.length, command: "setup", action: "remove", host: name, removed }))
    else {
      console.log(`\nRemoved Effect CI host ${name}:`)
      for (const entry of removed) console.log(`  ${entry.result === "deleted" ? "✓" : entry.result === "absent" ? "-" : "✗"} ${entry.resource} ${entry.name}${entry.result === "absent" ? " (not found)" : ""}`)
      if (!hasTokenProfile) console.log(`  (no ${tokenProfile} cf profile: delete an "effect-ci ${name} issuer" API token yourself if you made one)`)
    }
    if (failed.length) process.exitCode = 1
    return
  }

  const emails = values.email?.length ? values.email : whoami.email ? [whoami.email] : []
  if (!emails.length) throw Error("Pass --email <address> for the people allowed to use this host.")
  let organization: { auth_domain?: string } | undefined
  try { organization = cf(["zero-trust", "organization", "get"], { quiet: true }) } catch { organization = undefined }
  if (!organization?.auth_domain)
    throw Error("Cloudflare Access needs a Zero Trust organization. Create one (free) at https://one.dash.cloudflare.com, then rerun.")

  // Deploy credentials, created from a cf login that can manage API tokens. By
  // default only when that login exists: setup never opens a browser on its own.
  const wantCredentials = values["no-deploy-credentials"] ? false : values["deploy-credentials"] ? true : hasTokenProfile
  if (values["deploy-credentials"] && !hasTokenProfile)
    throw Error(`--deploy-credentials creates API tokens with the cf profile ${tokenProfile}. Authorize it once (opens the browser), then rerun:\n  ${authorize}`)
  if (!wantCredentials && !values["no-deploy-credentials"])
    log(`Runs on main will not get deploy credentials: the cf profile ${tokenProfile} does not exist. To add them, run\n  ${authorize}\nthen rerun pnpx effect-ci@latest setup.`)
  type PermissionGroup = { id: string; name: string; scopes?: ReadonlyArray<string> }
  let deployGroups: { issuer: PermissionGroup; workers: PermissionGroup } | undefined
  if (wantCredentials) {
    const group = (groupName: string, scope: string) => {
      let groups: ReadonlyArray<PermissionGroup>
      try { groups = cf(["--profile", tokenProfile, "user", "tokens", "permission-groups", "list", "--name", encodeURIComponent(groupName)], { quiet: true }) }
      catch { throw Error(`The cf profile ${tokenProfile} cannot manage API tokens. Authorize it again, then rerun:\n  cf auth logout --profile ${tokenProfile}; ${authorize}`) }
      const found = groups.find(entry => entry.name === groupName && (entry.scopes ?? [scope]).includes(scope))
      if (!found) throw Error(`Permission group ${groupName} not found`)
      return found
    }
    deployGroups = { issuer: group("API Tokens Write", "com.cloudflare.api.user"), workers: group("Workers Scripts Write", "com.cloudflare.api.account") }
  }

  // 1. Deploy: Worker, Workflows (with the Artifacts push subscription) and the workspace container.
  let url = existsSync(credentials) ? parseEnv(readFileSync(credentials, "utf8")).EFFECT_CI_REMOTE_URL : undefined
  const started = Date.now()
  if (!values["skip-deploy"]) {
    const source = options.source
    if (!source) throw Error("This effect-ci build has no host bundle. Install effect-ci from npm (pnpx effect-ci@latest setup), or run pnpm run deploy in apps/effect-ci.")
    let directory = cwd
    const deployArgs = ["deploy"]
    if (source.kind === "prebuilt") {
      directory = join(tmpdir(), `effect-ci-setup-${name}-${process.pid}`)
      renderBuildOutput(source.template, join(directory, ".cloudflare", "output", "v1"), profile, { cliVersion: source.cliVersion, accountId })
      deployArgs.push("--prebuilt")
    }
    show(deployArgs)
    try {
      const output = await new Promise<string>((resolve, reject) => {
        let text = ""
        const child = spawn("cf", deployArgs, { cwd: directory, stdio: ["ignore", "pipe", "pipe"],
          env: { ...settings, CLOUDFLARE_ACCOUNT_ID: accountId } })
        // Keep stdout for this command's own result.
        child.stdout.on("data", chunk => { text += chunk; process.stderr.write(chunk) })
        child.stderr.on("data", chunk => { text += chunk; process.stderr.write(chunk) })
        child.on("error", reject).on("close", code => code === 0 ? resolve(text) : reject(Error(`cf deploy exited with ${code}`)))
      })
      url = output.match(new RegExp(`https://${name}\\.[a-z0-9-]+\\.workers\\.dev`))?.[0] ?? url
    } finally {
      if (source.kind === "prebuilt") rmSync(directory, { recursive: true, force: true })
    }
  }
  const deploySeconds = Math.round((Date.now() - started) / 1000)
  if (!url) throw Error("Could not find the Worker's workers.dev URL in the cf deploy output")
  const worker = cf<{ id: string; name: string }>(["workers", "get", name])

  // 2. A service token for agents and CI. Its secret is shown once; keep it in a private file.
  type ServiceToken = { id: string; name: string; client_id: string; client_secret?: string }
  let token = cf<ReadonlyArray<ServiceToken>>(["zero-trust", "access", "service-tokens", "list", "--name", tokenName])
    .find(entry => entry.name === tokenName)
  let credentialsWarning: string | undefined
  if (!token) {
    token = cf<ServiceToken>(["zero-trust", "access", "service-tokens", "create", "--name", tokenName, "--duration", "8760h"])
    mkdirSync(configDirectory(), { recursive: true, mode: 0o700 })
    writeFileSync(credentials, [
      `# Effect CI host ${name}: Access service token ${tokenName} (${token.id}). Keep this file private.`,
      `EFFECT_CI_REMOTE_URL=${url}`,
      `CF_ACCESS_CLIENT_ID=${token.client_id}`,
      `CF_ACCESS_CLIENT_SECRET=${token.client_secret}`,
      "",
    ].join("\n"), { mode: 0o600 })
    chmodSync(credentials, 0o600)
    log(`Saved the service token's client ID and secret to ${credentials} (mode 600).`)
  } else if (!existsSync(credentials)) {
    credentialsWarning = `Service token ${tokenName} exists, but ${credentials} does not. Its secret cannot be shown again: rotate it with ` +
      `cf zero-trust access service-tokens rotate ${token.id} and save the new client secret yourself.`
    log(credentialsWarning)
  }

  // 3. One Access app covering every hostname of the Worker (workers.dev, routes, previews).
  const body = {
    type: "self_hosted", name,
    destinations: [{ type: "worker", worker_id: worker.id }],
    session_duration: "24h", app_launcher_visible: false,
    policies: [
      { name: "operators", decision: "allow", include: emails.map(email => ({ email: { email } })) },
      { name: "agents", decision: "non_identity", include: [{ service_token: { token_id: token.id } }] },
    ],
  }
  type AccessApp = { id: string; aud: string; name: string }
  const existing = cf<ReadonlyArray<AccessApp>>(["zero-trust", "access", "applications", "list", "--name", name, "--exact"])
    .find(entry => entry.name === name)
  const accessApp = existing
    ? cf<AccessApp>(["zero-trust", "access", "applications", "update", existing.id, "--body", JSON.stringify(body)])
    : cf<AccessApp>(["zero-trust", "access", "applications", "create", "--body", JSON.stringify(body)])

  // 4. Pin the app: the Worker then trusts only this application's AUD.
  cf(["workers", "secrets", "update", "EFFECT_CI_ACCESS_AUD", "--worker", name, "--type", "secret_text", "--text", accessApp.aud])

  // 5. The receipt key: the host signs receipts for checks agents ran, and reuses a
  // check only for receipts it signed. Generated here once, never printed or saved
  // locally; it exists only as this Worker's secret. Rotating it voids old receipts.
  const secrets = cf<ReadonlyArray<{ name: string }>>(["workers", "secrets", "list", "--worker", name])
  if (!secrets.some(secret => secret.name === "EFFECT_CI_RECEIPT_KEY")) {
    const key = JSON.stringify(generateKeyPairSync("ed25519").privateKey.export({ format: "jwk" }))
    show(["workers", "secrets", "update", "EFFECT_CI_RECEIPT_KEY", "--worker", name, "--type", "secret_text", "--text", "<generated Ed25519 JWK>"])
    cf(["workers", "secrets", "update", "EFFECT_CI_RECEIPT_KEY", "--worker", name, "--type", "secret_text", "--text", key], { quiet: true })
  }

  // 6. Whose passes the host vouches for: the operators and the agent service token,
  // unless EFFECT_CI_RECEIPT_IDENTITIES lists others. Anyone else Access admits (a
  // broader policy later) can still run CI, but their checks always run on the host.
  const receiptIdentities = process.env.EFFECT_CI_RECEIPT_IDENTITIES ?? [...emails, `service-token:${token.client_id}`].join(",")
  cf(["workers", "secrets", "update", "EFFECT_CI_RECEIPT_IDENTITIES", "--worker", name, "--type", "secret_text", "--text", receiptIdentities])

  // 7. Deploy credentials. Prefer an issuer, so each main run gets its own
  // short-lived token. If the issuer cannot be created, fall back to one
  // long-lived Workers Scripts Write token. Rerunning rolls (rotates) either.
  let deployMode: "issuer" | "token" | "none" = "none"
  if (deployGroups) {
    const user = cf<{ id: string }>(["user", "get"], { quiet: true })
    const tokens = cf<ReadonlyArray<UserToken>>(["--profile", tokenProfile, "user", "tokens", "list"])
    /** Create a user token by name, or roll the existing one. Returns only its value. */
    const ensure = (userTokenName: string, policies: unknown): string => {
      const found = tokens.find(entry => entry.name === userTokenName)
      show(["--profile", tokenProfile, "user", "tokens", ...(found ? ["roll", found.id, "--force"] : ["create", "--name", userTokenName])])
      const result = found
        // Non-interactive `roll` aborts at its confirmation prompt without --force.
        ? cf<string | { value?: string }>(["--profile", tokenProfile, "user", "tokens", "roll", found.id, "--force"], { quiet: true })
        : cf<UserToken>(["--profile", tokenProfile, "user", "tokens", "create", "--name", userTokenName, "--policies", JSON.stringify(policies)], { quiet: true })
      const value = typeof result === "string" ? result : result?.value
      if (!value || /[\r\n]/.test(value)) throw Error(`No value for token ${userTokenName}`)
      return value
    }
    const secret = (key: string, value: string) => {
      show(["workers", "secrets", "update", key, "--worker", name, "--type", "secret_text", "--text", `<${key}>`])
      cf(["workers", "secrets", "update", key, "--worker", name, "--type", "secret_text", "--text", value], { quiet: true })
    }
    const remove = (key: string) => { try { cf(["workers", "secrets", "delete", key, "--worker", name, "--force"], { quiet: true }) } catch { /* absent */ } }
    /** Delete the other mode's user token, so switching modes leaves no live credential behind. */
    const revoke = (userTokenName: string) => {
      for (const entry of tokens.filter(entry => entry.name === userTokenName)) {
        try { cf(["--profile", tokenProfile, "user", "tokens", "delete", entry.id, "--force"]) }
        catch { log(`Could not delete user token ${userTokenName} (${entry.id}). Delete it yourself.`) }
      }
    }
    let issuerValue: string | undefined
    try {
      issuerValue = ensure(`effect-ci ${name} issuer`, [{ effect: "allow", permission_groups: [{ id: deployGroups.issuer.id }],
        resources: { [`com.cloudflare.api.user.${user.id}`]: "*" } }])
    } catch (error) {
      log(`Could not create a token issuer (${(error as Error).message.split("\n")[0]}). Falling back to one long-lived Workers Scripts Write token.`)
    }
    if (issuerValue) {
      secret("CLOUDFLARE_TOKEN_ISSUER", issuerValue)
      remove("CLOUDFLARE_DEPLOY_TOKEN")
      revoke(`effect-ci ${name} deploy`)
      deployMode = "issuer"
    } else {
      secret("CLOUDFLARE_DEPLOY_TOKEN", ensure(`effect-ci ${name} deploy`, [{ effect: "allow", permission_groups: [{ id: deployGroups.workers.id }],
        resources: { [`com.cloudflare.api.account.${accountId}`]: "*" } }]))
      remove("CLOUDFLARE_TOKEN_ISSUER")
      revoke(`effect-ci ${name} issuer`)
      deployMode = "token"
    }
  }

  const next = [`pnpx effect-ci login ${url}`, "pnpx effect-ci push"]
  const agents = `pnpx effect-ci --env-file ${credentials} push`
  if (format === "json") {
    console.log(JSON.stringify({
      schemaVersion: 1, ok: true, command: "setup", action: "deploy",
      host: { name, url, accountId, instanceType: profile.instance, maxRuns: profile.maxRuns,
        image: profile.image ?? "cloudflare/debian-trixie", artifactsNamespace: profile.artifactsNamespace },
      access: { application: accessApp.id, authDomain: organization.auth_domain, allowed: emails, serviceToken: { name: tokenName, id: token.id } },
      credentialsFile: existsSync(credentials) ? credentials : null,
      deployCredentials: deployMode === "none" ? { mode: "none", enable: authorize } : { mode: deployMode, refs: profile.deployRefs },
      deploySeconds,
      next: { people: next, agents },
      ...(credentialsWarning ? { warnings: [credentialsWarning] } : {}),
    }))
    return
  }
  console.log(`
Effect CI host ${name} is deployed at ${url}
Protected by Cloudflare Access app ${accessApp.id} (${organization.auth_domain}); allowed: ${emails.join(", ")}, service token ${tokenName}.

People:  ${next[0]}
         ${next[1]}        # in your app's Git repository
Agents:  ${agents}
${deployMode === "issuer" ? `Deploys: runs on ${profile.deployRefs} get their own 30-minute Workers Scripts Write token as CLOUDFLARE_API_TOKEN, revoked when the run ends.`
  : deployMode === "token" ? `Deploys: runs on ${profile.deployRefs} get the long-lived Workers Scripts Write token "effect-ci ${name} deploy" as CLOUDFLARE_API_TOKEN.`
  : `Deploys: off. To let runs on ${profile.deployRefs} deploy, run ${authorize}, then rerun pnpx effect-ci@latest setup.`}
Remove:  pnpx effect-ci@latest setup --remove${name === "effect-ci" ? "" : ` --name ${name}`}`)
}
