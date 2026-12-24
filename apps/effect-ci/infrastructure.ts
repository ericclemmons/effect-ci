import * as Alchemy from "alchemy"
import * as Alchemist from "alchemy/Alchemist"
import { Action } from "alchemy/Action"
import { SuppressMissingProviderConfig } from "alchemy/Auth/Profile"
import * as Output from "alchemy/Output"
import { localState } from "alchemy/State/LocalState"
import { passphraseEncryption } from "alchemy/State/PassphraseEncryption"
import * as CloudflareState from "@alchemy.run/cloudflare/StateStore"
import * as GitHub from "@alchemy.run/github"
import * as RemovalPolicy from "alchemy/RemovalPolicy"
import * as Cloudflare from "@alchemy.run/cloudflare"
import { CloudflareEnvironment } from "@alchemy.run/cloudflare/CloudflareEnvironment"
import { Credentials } from "@distilled.cloud/cloudflare/Credentials"
import * as Providers from "@effect-ci/alchemy-cloudflare"
import * as Access from "@distilled.cloud/cloudflare/zero-trust"
import * as R2 from "@distilled.cloud/cloudflare/r2"
import * as User from "@distilled.cloud/cloudflare/user"
import * as Workers from "@distilled.cloud/cloudflare/workers"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Logger from "effect/Logger"
import * as Redacted from "effect/Redacted"
import * as Stream from "effect/Stream"
import { execFileSync, spawnSync } from "node:child_process"
import { createPrivateKey, randomUUID } from "node:crypto"
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join, relative } from "node:path"
import { parseEnv } from "node:util"
import { cloudflareLogin, LOGIN_HINT } from "./cloudflare-login.ts"
import { containersTokenAllowed } from "./containers-token.ts"
import { hostProfile } from "./host-profile.ts"
import { applicationIds, bucketRule, hostRecord, keepStartedBy, keepTeardown, mayEmptyBucket, merged, refuseMissingStore, refuseNoAccount, refuseOtherAccount, type HostRecord } from "./host-record.ts"
import { appChanged, cacheRules, deleteContainers, hostApps, hostThings, otherThings, refuseHalfGone, refuseTaken, workerContainers, workerImages, type App } from "./host-ownership.ts"
import { hostOrigin, hostProjects, refuseAnothers, refuseElsewhere, refuseShared, sharedNotice, type HostProject } from "./host-project.ts"
import { firstBudget } from "./budget.ts"
import { secretForm, secretPrefix } from "./src/stored-secrets.ts"
import { hostAccess, HostAccessProvider } from "./host-access.ts"
import { keepSettings, liveHost, refuseOlder, runsInProgress } from "./live-settings.ts"
import { confirmOperators, keepOperators, prepareLogins, wantedPeople, type Ask, type SignIn } from "./sign-in.ts"
import { publishedCliVersion } from "./src/published-cli.ts"
import type { HostSource } from "./host-source.ts"
import { checkPlanner } from "./plan-sdk-source.ts"
import { buildContext, setupProject, deployedContent, imageList, placeImages, workflowImages, type LiveImage } from "./workflow-images.ts"
import { accessIssuerFromLogin } from "./src/git-auth.ts"
import { deleteRepositoryImages, registryCatalog, registryCredential } from "./src/host-images.ts"
import { deleteSnapshotTree, snapshotsOf } from "./src/snapshot-sweep.ts"

export const hostConfigDirectory = () => join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "effect-ci")

// The deployment state lives under the effect-ci config directory, encrypted with a
// passphrase generated on first deploy. Keep both to redeploy from another machine.
const statePassphrase = () => {
  const file = join(hostConfigDirectory(), "alchemy-state-passphrase")
  if (existsSync(file)) return readFileSync(file, "utf8").trim()
  const passphrase = `${randomUUID()}${randomUUID()}`.replaceAll("-", "")
  mkdirSync(hostConfigDirectory(), { recursive: true, mode: 0o700 })
  writeFileSync(file, passphrase, { mode: 0o600 })
  return passphrase
}

/** Setup creates the host's API tokens with the login itself, so check it may before deploying anything. */
const assertCanCreateTokens = async (token: string, source: "token" | "login") => {
  const response = await fetch("https://api.cloudflare.com/client/v4/user/tokens?per_page=1", { headers: { authorization: `Bearer ${token}` } })
  if (response.ok) return
  if (response.status === 400 || response.status === 401) throw Error(`The Cloudflare login is expired or invalid. ${LOGIN_HINT}`)
  if (response.status !== 403) throw Error(`Cloudflare API /user/tokens failed with HTTP ${response.status}`)
  throw Error(source === "token"
    ? "Setup creates the host's API tokens, and CLOUDFLARE_API_TOKEN can't. Give it the user permission API Tokens Write, or unset it to use your cf login."
    : `Setup creates the host's API tokens, and your cf login can't (it lacks the user-api-tokens.write scope). Log in again with cf's default scopes, which include it, then rerun setup:
  cf auth login --force`)
}

/** The effect-ci version a deploy of `source` puts on the host. */
const sourceVersion = (source: HostSource): string => source.kind === "prebuilt" ? source.cliVersion
  : (JSON.parse(readFileSync(join(source.app, "../../packages/effect-ci/package.json"), "utf8")) as { version: string }).version

/** What the host records as its version. From source, main keeps a release's number until the next one: the commit says where. */
const hostVersion = (source: HostSource): string => {
  if (source.kind === "prebuilt") return source.cliVersion
  const commit = spawnSync("git", ["-C", source.app, "rev-parse", "--short=12", "HEAD"], { encoding: "utf8" })
  return `${sourceVersion(source)}+${commit.status === 0 ? commit.stdout.trim() : "source"}`
}

/** Authenticate with the cf login and default the operator to the logged-in user. For the host itself
 * (`host`), settings this deploy doesn't name stay as the live host has them, and a deploy of `source`
 * older than the live host is refused. `takeNothingOver`: stop when the account has something under the
 * host's names that its state doesn't show to be its own, the state is of a host in another account, or the host
 * isn't `project`'s to set up. */
export const prepareDeployment = async (options: { readonly host?: boolean; readonly source?: HostSource; readonly takeNothingOver?: boolean; readonly project?: HostProject | undefined; readonly budget?: number | "off" | undefined } = {}) => {
  const given = options.host ? Object.keys(process.env).find(name => name.startsWith(secretPrefix)) : undefined
  if (given) throw Error(`Setup takes no secrets, so nothing was changed. Take ${given} out of the environment, and once the host is up:\n  ci secrets set <name> --host <where it may go>`)
  const login = await cloudflareLogin(), givenToken = !!process.env.CLOUDFLARE_API_TOKEN
  process.env.CLOUDFLARE_API_TOKEN = login.token
  process.env.CLOUDFLARE_ACCOUNT_ID = login.accountId
  process.env.ALCHEMY_DIR ??= join(hostConfigDirectory(), "alchemy")
  process.env.ALCHEMY_STATE_PASSPHRASE ??= statePassphrase()
  let access: SignIn | undefined, deployed = false, unfinished = false, fresh = false, containersToken: boolean | undefined
  if (options.host) {
    const name = process.env.EFFECT_CI_WORKER_NAME || "effect-ci", origin = options.takeNothingOver ? await hostOrigin(login, name) : undefined
    if (options.project) refuseElsewhere(login, options.project, origin, "setup")
    const live = await liveHost(login, name, process.env)
    // Only the host itself says it has one.
    delete process.env.EFFECT_CI_FIRST_BUDGET
    keepSettings(process.env, live.settings)
    const record = options.takeNothingOver ? await readRecord(login, name) : undefined
    if (record) {
      await refuseOtherAccount(login, name, record, "setup")
      if (options.project) refuseAnothers(name, record, options.project, "setup")
      refuseTaken(login, name, record, await hostThings(login, name, record, "setup"), "setup", origin)
      refuseHalfGone(name, record)
      const notice = options.project && record.names.length ? sharedNotice(name, record, options.project, await hostProjects(login, process.env.EFFECT_CI_ARTIFACTS_NAMESPACE || name).catch(() => undefined)) : undefined
      if (notice) console.error(notice)
      unfinished = record.unfinished.length > 0
      fresh = !record.names.length
    }
    if (options.source && live.broken) throw live.broken
    if (options.source) {
      refuseOlder(process.env, name, live.version, hostVersion(options.source), options.source.kind)
      keepOperators(process.env, name, live.access, login.email)
    }
    access = live.access
    deployed = live.version !== undefined
    if (options.source) containersToken = live.containersToken
    process.env.EFFECT_CI_LIVE_IMAGES = JSON.stringify(live.images.map(image => {
      const repository = image.ref.slice(image.ref.lastIndexOf("/") + 1).split("@")[0]!
      return record?.containers.some(({ name }) => name === repository) ? { ...image, recorded: repository } : image
    }))
    // Built by a deploy that stopped before the host named them, so no run starts them.
    process.env.EFFECT_CI_UNNAMED_IMAGES = (record?.containers ?? []).map(({ name }) => name).filter(name => /^effectci-image-/.test(name) && !live.images.some(({ ref }) => ref.includes(`/${name}@`))).join(",")
    process.env.EFFECT_CI_RUNS_IN_PROGRESS = options.takeNothingOver && live.images.length && !await runsInProgress(login, name, process.env) ? "0" : "1"
    // Never a budget for a host that was there: an unreadable version is "".
    if (options.source && live.version === undefined) process.env.EFFECT_CI_FIRST_BUDGET = await firstBudget(login, options.budget)
  }
  // CI reuses the issuer itself: it may manage this user's API tokens, its own included.
  if (!process.env.EFFECT_CI_TOKEN_ISSUER) {
    if (deployFromMain()) await assertCanCreateTokens(login.token, givenToken ? "token" : "login")
    else if (!await containersTokenAllowed(login.token, login.accountId, containersToken)) process.env.EFFECT_CI_CONTAINERS_TOKEN = "off"
    process.env.EFFECT_CI_TOKEN_ISSUER = login.token
  }
  // Named by keepOperators for a deploy of the host.
  if (!(options.host && options.source) && !process.env.EFFECT_CI_OPERATOR_EMAILS && login.email) process.env.EFFECT_CI_OPERATOR_EMAILS = login.email
  return { ...login, access, deployed, unfinished, fresh }
}

/** What a deploy from source bundles beside the Worker's own code, built from this checkout: the plan sandbox's
 * SDK, which an install that changes no dependency leaves as it was, and the repository browser (repo-browser/)
 * the Worker serves at /repos. Packaged hosts ship both inside host/index.js. */
export const buildSources = (app: string) => {
  execFileSync(process.execPath, [join(app, "scripts/plan-sdk.mjs")], { cwd: app, stdio: ["ignore", "inherit", "inherit"] })
  execFileSync(process.execPath, [join(app, "node_modules/vite/bin/vite.js"), "build", "--config", join(app, "repo-browser/vite.config.ts"), "--logLevel", "warn"],
    { cwd: app, stdio: ["ignore", "inherit", "inherit"] })
}

// Access applications need the account's Zero Trust organization. A fresh account has
// none, so create it (Cloudflare picks its team domain); an existing one is left as it is.
// A token that can't read organizations (CI's deploy token) deploys a host whose
// organization already exists, so it leaves it alone too.
const ZeroTrustOrganization = Action("ZeroTrustOrganization", ({ accountId }: { accountId: string }) => Effect.gen(function* () {
  const existing = yield* Access.listOrganizationsForAccount({ accountId }).pipe(
    Effect.map(organization => organization.authDomain ? "exists" : "missing"),
    Effect.catchTag("OrganizationNotFound", () => Effect.succeed("missing")),
    Effect.orElseSucceed(() => "unreadable"))
  if (existing === "missing") yield* Access.createOrganizationForAccount({ accountId })
  return existing
}))

const AgentCredentials = Action("AgentCredentials", ({ name, url, clientId, clientSecret }: {
  name: string; url: string; clientId: string; clientSecret: Redacted.Redacted<string> | undefined;
}) => Effect.sync(() => {
  const directory = hostConfigDirectory()
  const file = join(directory, `${name}.env`)
  // CI has no host env file: the job's own Access service token is the previous one.
  const previous = existsSync(file) ? parseEnv(readFileSync(file, "utf8")) : process.env
  const secret = clientSecret ? Redacted.value(clientSecret) : previous.CF_ACCESS_CLIENT_ID === clientId ? previous.CF_ACCESS_CLIENT_SECRET : undefined
  if (!secret) throw Error("Restore the host env file, or increment EFFECT_CI_SERVICE_TOKEN_VERSION to rotate the agent token")
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  writeFileSync(file, `EFFECT_CI_REMOTE_URL=${url}\nCF_ACCESS_CLIENT_ID=${clientId}\nCF_ACCESS_CLIENT_SECRET=${secret}\n`, { mode: 0o600 })
  chmodSync(file, 0o600)
  return file
}))

/** Deletes the images of these repositories from the account's registry, once the host no longer names them. */
const UnneededImages = Action("UnneededImages", ({ repositories }: { repositories: ReadonlyArray<string>; worker: string }) => Effect.promise(async () => {
  const { CLOUDFLARE_ACCOUNT_ID: accountId, CLOUDFLARE_API_TOKEN: token } = process.env
  const failed = await registryCredential({ host: "registry.cloudflare.com", accountId: accountId!, repository: "" }, token!, ["push", "pull"])
    .then(async credential => { for (const repository of repositories) await deleteRepositoryImages(`${accountId}/${repository}`, credential) }).then(() => undefined, String)
  // The host is up without them: say what is left instead of failing its deploy.
  if (failed) console.error(`Images the host no longer needs weren't deleted (${failed}). Delete them yourself:\n${repositories.map(repository => `  cf containers images list | grep ${repository}`).join("\n")}`)
  return repositories
}))

/** The Access team that signs this host's JWTs (`https://<team>.cloudflareaccess.com`),
 * read from where Access sends an unauthenticated visitor, so no extra API permission is needed. */
const AccessIssuer = Action("AccessIssuer", ({ url }: { url: string; aud: string }) => Effect.promise(async () => {
  for (let attempt = 0; attempt < 30; attempt++) {
    const response = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(10_000) }).catch(() => undefined)
    const issuer = accessIssuerFromLogin(response?.headers.get("location"))
    if (issuer) return issuer
    await new Promise(resolve => setTimeout(resolve, 2000))
  }
  throw Error(`${url} did not redirect to a Cloudflare Access login; is the Access application attached?`)
}))

/** `owner/repo` whose GitHub environment (named after the stage) receives the
 * secrets a GitHub Actions deploy job uses. Written from a workstation only: CI's
 * GITHUB_TOKEN cannot write secrets, and the job already has them. */
const githubRepository = () => process.env.CI ? undefined : process.env.EFFECT_CI_GITHUB_REPOSITORY

/** `setup --deploy-from-main` (and this repo's host CD): two user API tokens, the issuer and
 * CI's deploy token. The issuer gives runs on main deploy credentials, and builds images and
 * deletes snapshots. A plain setup creates no API tokens and has none of those. A host set up
 * with it keeps it (live-settings.ts); `--no-deploy-from-main` deletes both tokens. */
// A host that deploys itself (EFFECT_CI_SELF_DEPLOY, selfDeploySecrets) deploys from main too.
const deployFromMain = () => ["1", "true"].includes(process.env.EFFECT_CI_DEPLOY_FROM_MAIN ?? "") || !!githubRepository() || !!process.env.EFFECT_CI_SELF_DEPLOY

/** The token that creates the host's API tokens: the cf login on a workstation (prepareDeployment), the issuer in CI. */
const issuerToken = () => {
  const token = process.env.EFFECT_CI_TOKEN_ISSUER
  if (!token) throw Error("EFFECT_CI_TOKEN_ISSUER is unset: deploy with effect-ci setup")
  return token
}

const cloudflareProviders = (issuer: string) => Layer.mergeAll(Providers.providers, HostAccessProvider.pipe(Layer.provide(Providers.providers)), Providers.withCredentials(
  "Cloudflare.ApiToken.UserApiToken", Cloudflare.ApiToken.UserApiTokenProvider(), Providers.tokenCredentials(issuer),
).pipe(Layer.provide(Providers.providers))) as typeof Providers.providers
// Always registered: a CI deploy forgets the retained GitHub rows, which needs the
// provider but never calls GitHub.
const providers = (issuer = issuerToken()) => Layer.mergeAll(cloudflareProviders(issuer), GitHub.providers()) as typeof Providers.providers

/** The issuer may not read /user (CI holds only the issuer), but its own token
 * policy names the user it manages. */
const issuerUser = (token: string) => Effect.tryPromise(async () => {
  const get = async (path: string) => {
    const response = await fetch(`https://api.cloudflare.com/client/v4${path}`, { headers: { authorization: `Bearer ${token}` } })
    if (!response.ok) throw Error(`Cloudflare API ${path.split("/").slice(0, 3).join("/")} failed (${response.status})`)
    return ((await response.json()) as { result: any }).result
  }
  const { id } = await get("/user/tokens/verify") as { id: string }
  const self = await get(`/user/tokens/${id}`) as { policies?: ReadonlyArray<{ resources?: Record<string, unknown> }> }
  const resource = self.policies?.flatMap(policy => Object.keys(policy.resources ?? {})).find(key => key.startsWith("com.cloudflare.api.user."))
  return { id: resource?.slice("com.cloudflare.api.user.".length) }
})

/** Account permissions a host deploy needs (the CI deploy token's scope). */
const deployPermissions = ["Workers Scripts Write", "Workers Containers Write", "Cloudchamber Write",
  "Access: Apps and Policies Write", "Access: Service Tokens Write", "Artifacts Write", "Secrets Store Write",
  "Workers R2 Storage Write", "Account Settings Read"]

/** `EFFECT_CI_SELF_DEPLOY=1`: the host deploys itself from its own project's `deploy host` step
 * (.agents/ci.ts). It gets what a deploy needs as operator secrets, `CI.secret("HOST_…")`, which the
 * host grants only to runs of commits it landed on its default branch (standalone-worker.ts):
 * the deploy token and issuer this stack mints, the operators, and where to deploy. Each deploy
 * writes them again, so the step's own deploy keeps them. Needs EFFECT_CI_STATE_STORE=cloudflare. */
const selfDeploySecrets = (host: { emails: ReadonlyArray<string>; deployToken: unknown; issuer: unknown }) => {
  if (!process.env.EFFECT_CI_SELF_DEPLOY) return {}
  if (process.env.EFFECT_CI_STATE_STORE !== "cloudflare") throw Error("EFFECT_CI_SELF_DEPLOY needs EFFECT_CI_STATE_STORE=cloudflare: the host's own deploy reads the state there")
  return {
    EFFECT_CI_SECRET_HOST_DEPLOY_TOKEN: host.deployToken, EFFECT_CI_SECRET_HOST_TOKEN_ISSUER: host.issuer,
    EFFECT_CI_SECRET_HOST_OPERATOR_EMAILS: Redacted.make(host.emails.join(",")),
    // Not the host's name or account: every secret value is scrubbed from all output, and a host named
    // `effect-ci` would scrub its own markers (an approval request). Commands get those plainly
    // (EFFECT_CI_HOST_NAME, EFFECT_CI_DEPLOY_ACCOUNT_ID in standalone-worker.ts).
  }
}

/** `EFFECT_CI_STATE_STORE=cloudflare` keeps deployment state in the account's
 * Cloudflare State Store (a Worker plus Secrets Store), so CI can deploy the host
 * with only a Cloudflare API token. Otherwise state is local and passphrase-encrypted. */
const hostState = () => process.env.EFFECT_CI_STATE_STORE === "cloudflare"
  ? CloudflareState.state({ ...(process.env.CLOUDFLARE_ACCOUNT_ID ? { accountId: process.env.CLOUDFLARE_ACCOUNT_ID } : {}) })
  : localState().pipe(Layer.provide(passphraseEncryption()), Layer.orDie)

export const hostStack = (source: HostSource) => Alchemy.Stack("EffectCI", {
  providers: providers(),
  state: hostState(),
}, Effect.gen(function* () {
  const profile = hostProfile({ ...process.env, EFFECT_CI_PROFILE: "standalone" })
  if (profile.profile !== "standalone") throw Error("Expected standalone host")
  const people = wantedPeople(process.env), { emails } = people
  const tokenVersion = Number(process.env.EFFECT_CI_SERVICE_TOKEN_VERSION ?? "1")
  if (!Number.isSafeInteger(tokenVersion) || tokenVersion < 1) throw Error("EFFECT_CI_SERVICE_TOKEN_VERSION must be a positive integer")
  if (source.kind === "prebuilt" && profile.dockerfile) throw Error("Packaged hosts use --image; Dockerfiles require the repository")
  const { accountId } = yield* yield* CloudflareEnvironment
  yield* ZeroTrustOrganization({ accountId })
  // R2 off on the account (10042): the host runs without the task cache.
  // A CI deploy token minted before the task cache can't read R2 yet: this deploy
  // grants it (DeployToken below, updated in place), and the next one adds the bucket.
  const r2 = yield* R2.listBuckets({ accountId }).pipe(Effect.as(true),
    Effect.catchIf(error => (error as { code?: number }).code === 10042,
      () => Effect.sync(() => (console.log("Task cache off: enable R2 at https://dash.cloudflare.com/?to=/:account/r2/overview, then rerun ci setup."), false))),
    Effect.catchIf(error => (error as { _tag?: string })._tag === "Unauthorized" && process.env.CI === "true",
      () => Effect.sync(() => (console.log("Task cache off for this deploy: the deploy token can't read R2 yet. This deploy grants it; the next deploy adds the task cache."), false))),
    Effect.orDie)
  // An account's first Worker makes its workers.dev address: until the next setup, that host's links go to the dashboard.
  const address = yield* Workers.getSubdomain({ accountId }).pipe(Effect.map(({ subdomain }) => `https://${profile.name}.${subdomain}.workers.dev`), Effect.orElseSucceed(() => undefined))
  const agents = yield* Cloudflare.Access.ServiceToken("Agents", { name: `${profile.name}-agents`, duration: "8760h", clientSecretVersion: tokenVersion })
  const access = yield* hostAccess({ name: profile.name, people, accountId, agents: agents.serviceTokenId })
  const keys = yield* Alchemy.KeyPair("ReceiptKey", { algorithm: "ed25519" })
  const token = issuerToken()
  const tokens = deployFromMain() ? yield* Effect.gen(function* () {
    const issuer = yield* Cloudflare.ApiToken.UserApiToken("TokenIssuer", Effect.gen(function* () {
      const user = yield* User.getUser({}).pipe(Effect.catch(() => issuerUser(token)))
      const groups = yield* User.listTokenPermissionGroups({}).pipe(Effect.map(result => result.result))
      const group = groups.find(group => group.name === "API Tokens Write" && group.scopes?.includes("com.cloudflare.api.user"))
      if (!user.id || !group?.id) throw Error("Cloudflare user token management permission is unavailable")
      return { name: `effect-ci ${profile.name} issuer`, policies: [{ effect: "allow" as const,
        permissionGroups: [{ id: group.id }], resources: { [`com.cloudflare.api.user.${user.id}`]: "*" } }] }
    }).pipe(Effect.provideService(Credentials, Providers.tokenCredentials(token)), Effect.orDie))
    // CI's deploy credential. The issuer mints it, so a CI deploy (which holds the
    // issuer) reconciles it like a workstation instead of leaving it stale.
    const deployToken = yield* Cloudflare.ApiToken.UserApiToken("DeployToken", Effect.gen(function* () {
      const groups = yield* User.listTokenPermissionGroups({}).pipe(Effect.map(result => result.result))
      const ids = deployPermissions.map(name => {
        const group = groups.find(group => group.name === name && group.scopes?.includes("com.cloudflare.api.account"))
        if (!group?.id) throw Error(`Permission group ${name} not found`)
        return { id: group.id }
      })
      return { name: `effect-ci ${profile.name} deploy`, policies: [{ effect: "allow" as const,
        permissionGroups: ids, resources: { [`com.cloudflare.api.account.${accountId}`]: "*" } }] }
    }).pipe(Effect.provideService(Credentials, Providers.tokenCredentials(token)), Effect.orDie))
    return { issuer, deployToken }
  }) : undefined
  // Without the issuer, one account token reaches the Containers API: image builds and snapshot deletes.
  const containersToken = tokens || process.env.EFFECT_CI_CONTAINERS_TOKEN === "off" ? undefined : yield* Cloudflare.ApiToken.AccountApiToken("ContainersToken", {
    name: `effect-ci ${profile.name} containers`, accountId,
    policies: [{ effect: "allow", permissionGroups: ["Workers Containers Write"], resources: { [`com.cloudflare.api.account.${accountId}`]: "*" } }],
  })
  const workspace = Cloudflare.Container("workspace", {
    schedulingPolicy: "durable_object",
    ...(profile.image ? { image: profile.image } : profile.dockerfile && source.kind === "source" ? { dockerfile: profile.dockerfile, context: relative(process.cwd(), source.app) || "." } : {}),
  })
  // The project's workflows choose their images (CI.image): each Dockerfile is
  // one more image of the workspace Durable Object, named after its content.
  const project = source.kind === "source" ? join(source.app, "../..", profile.root) : setupProject(process.cwd(), profile.root)
  // A Dockerfile no deploy has built yet (a pull request's) is built by its run.
  // So is one whose build would read uncommitted files: no run's commit can name that content.
  const found = (yield* Effect.promise(() => Promise.all(workflowImages(project).map(async image => ({ ...image, content: await deployedContent(image) })))))
    .flatMap(({ content, ...image }) => content === undefined ? [] : [{ ...image, content: content.key, ...(content.inputs ? { inputs: content.inputs } : {}) }])
  // The host sets EFFECT_CI_HOST_REPOSITORY on a run's commands, and setup for the project it runs in.
  // A deploy on the host is a step in an image of its own.
  const placed = placeImages(found, JSON.parse(process.env.EFFECT_CI_LIVE_IMAGES || "[]") as ReadonlyArray<LiveImage>, process.env.EFFECT_CI_HOST_REPOSITORY,
    image => process.env.EFFECT_CI_RUNS_IN_PROGRESS !== "0" || image.id === process.env.EFFECT_CI_IMAGE)
  if (placed.kept.length) console.error(`Kept on ${profile.name}, though this repository doesn't declare them: ${placed.kept.map(image => `${image.id} (${image.owners.join(", ") || "whose isn't recorded"})`).join(", ")}`)
  if (placed.rollback.length) console.error(`Not needed any more, but kept to roll back to the version before this one: ${placed.rollback.map(image => image.id).join(", ")}. The next update removes them.`)
  if (placed.waiting.length) console.error(`Not needed any more, but a run in progress may use them: ${placed.waiting.map(image => image.id).join(", ")}. A later update removes them.`)
  const held = [...placed.kept, ...placed.rollback, ...placed.waiting]
  const images = [
    ...placed.declared.map(image => Cloudflare.Container(image.id, { schedulingPolicy: "durable_object", ...buildContext({ ...image, name: image.id }) })),
    ...held.map(image => Cloudflare.Container(image.id, { schedulingPolicy: "durable_object", image: image.ref })),
  ]
  const run = yield* Providers.Workflow("Run", { workflowName: profile.name, className: "EffectCIWorkflow", scriptName: profile.name, concurrency: { limit: profile.maxRuns } })
  const push = yield* Providers.Workflow("Push", { workflowName: `${profile.name}-push`, className: "ArtifactsPushWorkflow", scriptName: profile.name })
  const cliVersion = source.kind === "prebuilt" ? source.cliVersion : yield* Effect.promise(() => publishedCliVersion(sourceVersion(source)))
  const worker = yield* Cloudflare.Worker("Host", {
    name: profile.name, workersDev: true,
    entrypoints: { GitCheckoutOutbound: {}, CredentialOutbound: {}, TaskCacheOutbound: {} },
    main: source.kind === "prebuilt" ? join(source.template, "index.js") : join(source.app, "src/standalone-worker.ts"),
    ...(source.kind === "prebuilt" ? { bundle: false } : {}),
    compatibility: { date: "2026-10-07", flags: ["nodejs_compat"] },
    observability: { enabled: true, headSamplingRate: 1, redactQueryString: true },
    // A run's checks share one Workflow invocation: five busy checks used up the default
    // 30 s of CPU in ~2 minutes ("Worker exceeded CPU time limit"). 5 minutes is the maximum.
    limits: { cpuMs: 300_000 },
    access,
    env: {
      EFFECT_CI_ACCESS_AUD: access.aud,
      ...(tokens ? { CLOUDFLARE_TOKEN_ISSUER: tokens.issuer.value } : {}),
      ...(containersToken ? { CLOUDFLARE_CONTAINERS_TOKEN: containersToken.value } : {}),
      WorkspaceContainer: Cloudflare.DurableObject("WorkspaceContainer", { storage: "sqlite", containers: [workspace, ...images] }),
      // One per host ("host"): check receipts, the run index, plans, manifests, built images and
      // the Container budget (host-object.ts).
      Host: Cloudflare.DurableObject("Host", { storage: "sqlite" }),
      // One per repository and branch (branch-object.ts): supersedes its runs' checks by inputs, holds
      // its merge queue and, on the default branch, the repository's schedule alarm.
      Branch: Cloudflare.DurableObject("Branch", { storage: "sqlite" }),
      // One per checkout pack: a run's checks fetch their commit from Artifacts once (GitPackStore).
      GitPackStore: Cloudflare.DurableObject("GitPackStore", { storage: "sqlite" }),
      ARTIFACTS: Cloudflare.Artifacts.Namespace("Artifacts", { namespace: profile.artifactsNamespace }),
      // Vite+ task results (task-cache.ts). No run is given it now (deleted-files.test.ts). Only the host
      // writes it, for default-branch runs; every object expires a day after upload.
      ...(r2 ? { TASK_CACHE: Cloudflare.R2.Bucket("TaskCache", {
        name: `${profile.name}-cache`,
        // Teardown has shown the bucket is the host's, and R2 refuses to delete one with anything in it.
        forceDestroy: true,
        lifecycleRules: [{ id: Output.map(access.applicationId, bucketRule), deleteObjectsTransition: { condition: { type: "Age", maxAge: 24 * 60 * 60 } },
          abortMultipartUploadsTransition: { condition: { type: "Age", maxAge: 24 * 60 * 60 } } }],
      }) } : {}),
      EFFECT_CI_PROJECT_ROOT: profile.root, ...(profile.instance ? { EFFECT_CI_INSTANCE_TYPE: profile.instance } : {}),
      EFFECT_CI_CLI_VERSION: cliVersion,
      EFFECT_CI_SECRETS: secretForm,
      // What deployed this host, which a source deploy may be before npm has it: an older one is refused.
      EFFECT_CI_HOST_VERSION: hostVersion(source),
      EFFECT_CI_RUN_CONTAINERS: String(profile.runContainers),
      EFFECT_CI_MAX_CONTAINERS: String(profile.maxContainers),
      EFFECT_CI_WORKSPACE_IMAGE: profile.image || profile.dockerfile ? "workspace" : "cloudflare/debian-trixie",
      ...(process.env.EFFECT_CI_DEPENDENCY_IMAGES === "0" ? { EFFECT_CI_DEPENDENCY_IMAGES: "0" } : {}),
      // The next setup reads these two back (live-settings.ts).
      ...(profile.image ? { EFFECT_CI_CUSTOM_IMAGE: profile.image } : {}),
      ...(process.env.EFFECT_CI_STATE_STORE ? { EFFECT_CI_STATE_STORE: process.env.EFFECT_CI_STATE_STORE } : {}),
      ...(process.env.EFFECT_CI_FIRST_BUDGET ? { EFFECT_CI_FIRST_BUDGET: process.env.EFFECT_CI_FIRST_BUDGET } : {}),
      EFFECT_CI_IMAGES: imageList([...placed.declared, ...held]),
      // A run that needs an image the host lacks pushes it to `<name>-ci-images`.
      EFFECT_CI_HOST_NAME: profile.name,
      // The host's own page of a run: every link of a run goes there.
      ...(address ? { EFFECT_CI_RUN_URL: `${address}/runs/{id}` } : {}),
      // The same run in Cloudflare's dashboard, which its page links to. The dashboard fills in the account.
      EFFECT_CI_DETAILS_URL: `https://dash.cloudflare.com/?to=/:account/workers/workflows/${profile.name}/instance/{id}`,
      // Testing an unreleased CLI: runs use this npm spec (a tarball URL) instead of the published release.
      ...(process.env.EFFECT_CI_CLI_PACKAGE ? { EFFECT_CI_CLI_PACKAGE: process.env.EFFECT_CI_CLI_PACKAGE } : {}),
      EFFECT_CI_ARTIFACTS_NAMESPACE: profile.artifactsNamespace, ...(profile.deployRefs ? { EFFECT_CI_DEPLOY_REFS: profile.deployRefs } : {}), EFFECT_CI_DEPLOY_ACCOUNT_ID: accountId,
    },
  })
  // Alchemy deletes the Container applications of the images that are gone from this list, not what is in the registry.
  const unneeded = [...placed.removed.flatMap(image => image.recorded ?? []),
    ...(process.env.EFFECT_CI_UNNAMED_IMAGES ?? "").split(",").filter(name => name && ![...placed.declared, ...held].some(({ id }) => name.startsWith(`effectci-${id}-`)))]
  if (unneeded.length) yield* UnneededImages({ repositories: unneeded, worker: Output.map(worker.url, url => url ?? "") })
  // Plain `git push` and event providers (a flag service, Cloudflare Notifications, Slack)
  // can't do Access's browser login, so one bypass app skips /git/* and /events/* (as Access
  // skips the OIDC and webhook paths). The Worker verifies each request itself: the token Git
  // sends (an Access JWT for the protected app's audience, or the API token) in git-auth.ts,
  // and each event's EFFECT_CI_EVENTS_SECRET signature in event-ingest.ts.
  const hostPath = (path: string) => Output.map(worker.url, url => { if (!url) throw Error("Worker URL missing"); return `${new URL(url).host}/${path}` })
  yield* Cloudflare.Access.Application("BypassAccess", {
    name: `${profile.name}-bypass`, type: "self_hosted", appLauncherVisible: false,
    domain: hostPath("git"),
    destinations: [{ type: "public", uri: hostPath("git") }, { type: "public", uri: hostPath("events") }],
    policies: [{ name: "host verifies git sign-in and event signatures", decision: "bypass", include: [{ everyone: {} }] }],
  })
  // git-auth.ts accepts JWTs from this team only.
  const accessIssuer = yield* AccessIssuer({ url: Output.map(worker.url, url => { if (!url) throw Error("Worker URL missing"); return url }), aud: access.aud })
  yield* Providers.WriteOnceWorkerSecret("AccessIssuerBinding", {
    scriptName: worker.workerName, name: "EFFECT_CI_ACCESS_ISSUER", value: Output.map(accessIssuer, value => Redacted.make(value)),
  })
  yield* Providers.WriteOnceWorkerSecret("ReceiptKeyBinding", {
    scriptName: worker.workerName, name: "EFFECT_CI_RECEIPT_KEY",
    value: Output.map(keys.privateKey, key => Redacted.make(JSON.stringify(createPrivateKey(Redacted.value(key)).export({ format: "jwk" })))),
  })
  // Omit scriptName for same-Worker bindings so Cloudflare exposes ctx.exports.
  // The custom resources own registration; these bindings only link the classes.
  yield* worker.bind("EffectCIWorkflow", { bindings: [{ type: "workflow", name: "EffectCIWorkflow", workflowName: profile.name, className: "EffectCIWorkflow" }] })
  // Plans a project with no Container (plan-isolate.ts): a sandboxed Dynamic Worker per workflow.
  yield* worker.bind("LOADER", { bindings: [{ type: "worker_loader", name: "LOADER" }] })
  yield* worker.bind("ArtifactsPushWorkflow", { bindings: [{ type: "workflow", name: "ArtifactsPushWorkflow", workflowName: `${profile.name}-push`, className: "ArtifactsPushWorkflow" }] })
  // What only the host itself uses (host-secrets.ts). A project's secrets are `ci secrets`' to write (secrets.ts):
  // Cloudflare keeps a secret a deploy leaves out.
  const secrets: Record<string, unknown> = {
    ...(process.env.EFFECT_CI_OUTBOUND_CREDENTIAL ? { EFFECT_CI_OUTBOUND_CREDENTIAL: Redacted.make(process.env.EFFECT_CI_OUTBOUND_CREDENTIAL) } : {}),
    ...(tokens ? selfDeploySecrets({ emails, deployToken: tokens.deployToken.value, issuer: tokens.issuer.value }) : {}),
  }
  const versionId = Object.keys(secrets).length
    ? (yield* Providers.WorkerSecrets("RunSecrets", { scriptName: worker.workerName, versionId: worker.versionId,
        secrets: secrets as Record<string, Redacted.Redacted<string>> })).versionId
    : worker.versionId
  yield* run.bind("host", { scriptName: worker.workerName, versionId })
  yield* push.bind("host", { scriptName: worker.workerName, versionId })
  yield* Providers.WorkerEventTriggers("PushEvents", {
    scriptName: worker.workerName,
    triggers: [{ type: "cf.artifacts.repo.pushed", filter: { namespace: profile.artifactsNamespace },
      targets: [{ type: "workflow", workflowName: push.workflowName, scriptName: worker.workerName }] }],
  })
  const credentialsFile = yield* AgentCredentials({ name: profile.name, url: Output.map(worker.url, url => { if (!url) throw Error("Worker URL missing"); return url }), clientId: agents.clientId, clientSecret: agents.clientSecret })
  const repository = githubRepository()
  if (repository) {
    const [owner, name] = repository.split("/") as [string, string]
    const environment = yield* GitHub.Environment("GitHubEnvironment", { owner, repository: name, name: profile.name })
      .pipe(RemovalPolicy.retain())
    const agentSecret = Output.map(credentialsFile, file => Redacted.make(parseEnv(readFileSync(file, "utf8")).CF_ACCESS_CLIENT_SECRET ?? ""))
    const secrets: Record<string, unknown> = {
      ...(tokens ? { EFFECT_CI_HOST_DEPLOY_TOKEN: tokens.deployToken.value, EFFECT_CI_TOKEN_ISSUER: tokens.issuer.value } : {}),
      EFFECT_CI_OPERATOR_EMAILS: Redacted.make(emails.join(",")),
      CF_ACCESS_CLIENT_ID: Output.map(agents.clientId, id => Redacted.make(id)), CF_ACCESS_CLIENT_SECRET: agentSecret,
    }
    // Retained: a CI deploy forgets these rows without deleting the secrets; the
    // next workstation deploy writes them again (by name, so nothing piles up).
    for (const [secret, value] of Object.entries(secrets))
      yield* GitHub.Secret(`GitHubSecret-${secret}`, { owner, repository: name, environment, name: secret, value: value as Redacted.Redacted })
        .pipe(RemovalPolicy.retain())
  }
  return { host: profile.name, url: worker.url, credentialsFile, maxContainers: profile.maxContainers }
}))

/** `project`: the one setup runs in, if any. */
export const deployHost = async (source: HostSource, options: { plan: boolean; project?: HostProject | undefined; budget?: number | "off" | undefined; ask?: Ask | undefined }) => {
  const { access, deployed, unfinished, fresh, ...login } = await prepareDeployment({ host: true, source, takeNothingOver: true, project: options.project, budget: options.budget })
  if (source.kind === "source") buildSources(source.app)
  const host = process.env.EFFECT_CI_WORKER_NAME || "effect-ci"
  const later = await prepareLogins(login, host, process.env, access, options)
  // A first setup that failed halfway left its application: this one still says who gets in.
  const before = deployed || !access || "unkept" in access ? access : undefined
  const program = Effect.gen(function* () {
    if (source.kind === "source") checkPlanner(source.app)
    const plan = yield* Alchemist.plan({ stack: hostStack(source), stage: host,
      // Nothing here is anyone else's (takeNothingOver). What a setup was making when it stopped has no id in the state,
      // and Alchemy asks whose it is.
      operation: "deploy", adopt: unfinished })
    if (options.plan) return { plan: [...plan.resources, ...plan.actions].map(resource => ({ action: resource.action, resource: resource.fqn })) }
    // Before anything is made: a setup that stops is gone on with by this project alone.
    if (fresh) yield* keepStartedBy(plan, options.project?.ids?.[0])
    return yield* Alchemist.apply(plan)
  })
  // Setup supplies the cf login's credentials itself: don't announce them as environment variables.
  const result = await runAlchemist(program)
  await confirmOperators(login, host, process.env, before, { plan: options.plan, ask: !options.plan && (later || before !== access) ? options.ask : undefined })
  return result
}

const runAlchemist = <A>(program: Effect.Effect<A, unknown, any>) =>
  Effect.runPromise(program.pipe(Effect.provide(Alchemist.layer()), Effect.provideService(Logger.LogToStderr, true),
    Effect.provideService(SuppressMissingProviderConfig, true), Effect.scoped) as Effect.Effect<A>)

/** All that failed is the task cache's bucket, which an unfinished upload holds: only R2's rule for it (`TaskCache`) clears that. */
const heldByUpload = (error: unknown) => {
  const failed = String(error instanceof Error ? error.message : error).split("\n").filter(line => line.trimStart().startsWith("✗"))
  return failed.length === 1 && /TaskCache .*multipart uploads/.test(failed[0]!)
}

/** A destroy plan reads the record alone, and asks Cloudflare nothing. */
const readRecord = (login: { readonly token: string }, host: string): Promise<HostRecord> =>
  runAlchemist(Alchemist.plan({ stack: Alchemy.Stack("EffectCI", { providers: providers(login.token), state: hostState() }, Effect.void), stage: host, operation: "destroy" }).pipe(Effect.flatMap(hostRecord)))

/** Delete everything setup recorded for the host (`--name`): lists it unless `confirm`.
 * Artifacts repositories and the GitHub environment are retained. One that stopped is gone on with by the next. */
export const destroyHost = async (source: HostSource, options: { project?: HostProject | undefined; confirm: boolean; apps?: "delete" | "keep" | undefined
  /** The live sites the person was shown when they said delete: no other is deleted. */
  shown?: ReadonlyArray<string> | undefined }) => {
  const login = await prepareDeployment({ host: true }), { project } = options
  const host = process.env.EFFECT_CI_WORKER_NAME || "effect-ci", origin = await hostOrigin(login, host)
  if (project) refuseElsewhere(login, project, origin, "teardown")
  // Before anything is looked up by name: whose host the record is about, and whether it has this one.
  await refuseMissingStore(login, host)
  const recorded = await readRecord(login, host)
  await refuseOtherAccount(login, host, recorded, "teardown")
  refuseNoAccount(host, recorded)
  const found = await hostThings(login, host, recorded, "teardown"), { runImagesAreOurs, workerIsOurs, bucketMade } = found
  refuseTaken(login, host, recorded, found, "teardown")
  const profile = hostProfile({ ...process.env, EFFECT_CI_PROFILE: "standalone" }), artifactsNamespace = profile.profile === "standalone" ? profile.artifactsNamespace : host
  const projects = recorded.names.length || recorded.tearingDown ? await hostProjects(login, artifactsNamespace) : []
  if (project) {
    refuseAnothers(host, recorded, project, "teardown")
    refuseShared(host, recorded, project, projects)
  }
  // The live sites the host's runs deployed: never deleted unless asked for, never forgotten without being told.
  const apps = await hostApps(login, host), proven = apps.filter(app => app.proven)
  if (options.confirm && proven.length && !options.apps) throw Error([`Nothing was deleted. Host ${host} deployed ${proven.length === 1 ? "this live site" : "these live sites"}:`,
    ...appLines(proven), "Say what happens to them:", `  ci teardown${flagsFor(host)} --yes --apps         # delete them too`, `  ci teardown${flagsFor(host)} --yes --keep-apps    # keep them live`].join("\n"))
  if (options.confirm && projects?.some(name => name !== project?.repository)) console.error(`These projects lose host ${host}: ${projects.join(", ")}`)
  const record = { ...recorded, containers: merged([...recorded.containers, ...workerIsOurs ? [...await workerContainers(login, host), ...await workerImages(login, host, recorded)] : []]) }
  const unrecorded = record.containers.filter(({ id }) => id !== "" && !recorded.containers.some(container => container.id === id) || recorded.tearingDown?.containers.some(container => container.id === id))
  const others = await otherThings(login, host, record)
  // Two things setup doesn't make itself are found through the state: snapshots, by the ids of the Container applications it
  // holds, and images, by the repositories those applications and the host's runs push to. They outlive the applications,
  // and the state's own rows go with those: this keeps what finds them until they are gone too.
  const target = { accountId: login.accountId, token: login.token }, ids = applicationIds(record.containers)
  const credential = await registryCredential({ host: "registry.cloudflare.com", accountId: login.accountId, repository: "" }, login.token, ["push", "pull"])
  const held = new Set([...record.containers.map(({ name }) => name), ...runImagesAreOurs ? [`${host}-ci-images`] : []].map(name => `${login.accountId}/${name}`))
  const images = async () => (await registryCatalog(credential)).filter(repository => held.has(repository))
  const repositories = await images(), snapshots = await snapshotsOf(target, ids)
  const program = Effect.gen(function* () {
    const destroyPlan = Alchemist.plan({ stack: hostStack(source), stage: host, operation: "destroy" }), first = yield* destroyPlan
    const plan = options.confirm && (yield* mayEmptyBucket(first, `${host}-cache`, () => cacheRules(login, host))) ? yield* destroyPlan : first
    // Actions (lookups, the agent env file) have nothing to delete: destroy only forgets their record.
    const resources = [...plan.resources.map(resource => ({ action: resource.action, resource: resource.fqn })),
      ...plan.actions.map(action => ({ action: "forget", resource: action.fqn })),
      ...unrecorded.filter(() => !recorded.tearingDown).map(({ name }) => ({ action: "delete", resource: `Container application ${name}` })),
      ...repositories.map(repository => ({ action: "delete", resource: `image ${repository.slice(login.accountId.length + 1)}` })),
      ...snapshots.length ? [{ action: "delete", resource: `${snapshots.length} Container snapshots` }] : []]
    let left = others.filter(({ ours }) => !ours), stopped: string | undefined
    const appsDeleted: string[] = [], appsLeft: Array<{ name: string; why: string }> = []
    if (options.confirm && (resources.length || record.tearingDown)) {
      const tearingDown = { ids: record.ids, audiences: record.audiences, containers: record.containers, bucket: record.tearingDown?.bucket ?? bucketMade }
      // The sites first: once the host is gone, nothing could prove they are its.
      // Each is read again right before its own delete, and one another Worker still uses is left: Cloudflare refuses it.
      if (options.apps === "delete") for (const app of proven) {
        if (options.shown && !options.shown.includes(app.name)) { appsLeft.push({ name: app.name, why: "not shown when you were asked" }); continue }
        const changed = yield* Effect.promise(() => appChanged(login, host, app.name))
        if (changed) { appsLeft.push({ name: app.name, why: changed }); continue }
        const response = yield* Effect.promise(() => fetch(`https://api.cloudflare.com/client/v4/accounts/${login.accountId}/workers/scripts/${encodeURIComponent(app.name)}`, { method: "DELETE", headers: { authorization: `Bearer ${login.token}` } }))
        if (response.ok || response.status === 404) { appsDeleted.push(app.name); continue }
        const { errors } = yield* Effect.promise(() => response.json().catch(() => ({})) as Promise<{ errors?: ReadonlyArray<{ message?: string }> }>)
        appsLeft.push({ name: app.name, why: `Cloudflare refused: ${errors?.[0]?.message ?? `HTTP ${response.status}`}` })
      }
      yield* keepTeardown(plan, tearingDown)
      // Access can still see a just-deleted application's policy using the agents
      // service token (service_token_in_use): plan what is left and delete it again.
      const destroyed = yield* Alchemist.apply(plan).pipe(Effect.catchIf(error => !heldByUpload(error), error => Effect.gen(function* () {
        for (let attempt = 1; ; attempt++) {
          yield* Effect.sleep(`${5 * attempt} seconds`)
          const rest = yield* destroyPlan
          const done = yield* Alchemist.apply(rest).pipe(Effect.as(true),
            Effect.catch(next => attempt < 4 ? Effect.succeed(false) : Effect.fail(next ?? error)))
          if (done) return
        }
      })), Effect.as(undefined), Effect.catch(error => Effect.succeed(heldByUpload(error)
        ? `R2 didn't delete the bucket ${host}-cache: an upload that never finished holds it, and R2 drops that within two days. Run teardown again then, for the bucket and what is left with it.` : error instanceof Error ? error.message : String(error))))
      // Listed again: an image still building when teardown started was pushed after the first listing.
      const deleted = yield* Effect.result(Effect.tryPromise({ try: async () => {
        if (destroyed === undefined) await deleteContainers(login, applicationIds(unrecorded))
        for (const repository of await images()) await deleteRepositoryImages(repository, credential)
        await deleteSnapshotTree(target, await snapshotsOf(target, ids))
      }, catch: error => error instanceof Error ? error.message : String(error) }))
      stopped = destroyed ?? (deleted._tag === "Failure" ? deleted.failure : undefined)
      // "Removed" is what Cloudflare says, not the state: whatever it still has is named. A deletion can take seconds to show.
      const look = async () => [...(await hostThings(login, host, { ...record, tearingDown }, "teardown")).things, ...await otherThings(login, host, record)]
      for (let attempt = 0; attempt < 3; attempt++) {
        if (attempt) yield* Effect.sleep("3 seconds")
        left = yield* Effect.promise(look)
        if (stopped !== undefined || !left.some(({ ours }) => ours)) break
      }
      // The agent token the AgentCredentials action wrote: its service token is gone.
      if (!left.some(({ what }) => what.startsWith("Access service token"))) rmSync(join(hostConfigDirectory(), `${host}.env`), { force: true })
      if (stopped === undefined && !left.some(({ ours }) => ours)) {
        yield* keepTeardown(plan, undefined)
        yield* keepStartedBy(plan, undefined)
      }
    }
    const done = options.confirm && (resources.length > 0 || record.tearingDown !== undefined)
    return { host, ...(origin ? { url: origin } : {}), projects, apps, appsDeleted, appsLeft, ...(options.apps ? { appsChoice: options.apps } : {}), deleted: done, removed: done && stopped === undefined && !left.length, plan: resources, left: left.map(({ what, still }) => ({ what, still })), ...(stopped === undefined ? {} : { stopped }),
      // What is left is the host's own, and the next teardown tries it again.
      again: options.confirm && (stopped !== undefined || left.some(({ ours }) => ours)), artifactsNamespace }
  })
  return runAlchemist(program)
}

const flagsFor = (host: string) => ` --name ${host}`
/** Each live site, and what deleting its Worker takes with it. */
export const appLines = (apps: ReadonlyArray<App>): ReadonlyArray<string> => [
  ...apps.map(({ name, durableObjects }) => `  ${name}${durableObjects ? ` (its ${durableObjects} Durable Object ${durableObjects === 1 ? "class" : "classes"} and all their data go with it)` : ""}`),
  "  Databases, KV namespaces and R2 buckets they use aren't touched."]
