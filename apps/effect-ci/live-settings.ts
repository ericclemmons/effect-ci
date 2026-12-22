// What a deployed host is set to, read from the host itself. `ci setup` and `deploy host` describe the
// whole host each time, so a setting this one doesn't name keeps the host's value, not the default.
// Read from Cloudflare, not the deploy's state: any computer, and the host's own deploy, sees the same.

import { parseImageList, type LiveImage } from "./workflow-images.ts"

type Env = Record<string, string | undefined>
type Login = { readonly token: string; readonly accountId: string }
interface Binding { readonly name: string; readonly type: string; readonly text?: string }
interface Rule { readonly email?: { readonly email?: string }; readonly service_token?: { readonly token_id?: string } }
/** Cloudflare's API answers in snake case, Alchemy's client in camel case. */
interface PolicyDemands { readonly approval_required?: boolean | null; readonly approvalRequired?: boolean | null; readonly isolation_required?: boolean | null; readonly isolationRequired?: boolean | null
  readonly purpose_justification_required?: boolean | null; readonly purposeJustificationRequired?: boolean | null }
interface Policy extends PolicyDemands { readonly mfa_config?: object | null; readonly mfaConfig?: object | null; readonly sessionDuration?: string | null; readonly name?: string; readonly decision?: string; readonly include?: ReadonlyArray<Rule>; readonly exclude?: ReadonlyArray<unknown>; readonly require?: ReadonlyArray<unknown> }
export interface Application { readonly id?: string; readonly name?: string; readonly aud?: string; readonly policies?: ReadonlyArray<Policy> }

/** Settings the Worker holds as plain text under the name setup reads them by. */
const plain = ["EFFECT_CI_INSTANCE_TYPE", "EFFECT_CI_RUN_CONTAINERS", "EFFECT_CI_MAX_CONTAINERS", "EFFECT_CI_DEPLOY_REFS",
  "EFFECT_CI_PROJECT_ROOT", "EFFECT_CI_ARTIFACTS_NAMESPACE", "EFFECT_CI_STATE_STORE"]

export interface LiveHost {
  /** The account has a Worker of the host's name, whether or not it still says it is a host. */
  readonly worker: boolean
  /** The variables setup reads. */
  readonly settings: Readonly<Record<string, string>>
  /** The effect-ci version that deployed it. */
  /** Undefined: no host. "": one that doesn't say. */
  readonly version: string | undefined
  /** Who may sign in now, or why setup can't write the same access again. Undefined: a new host. */
  readonly access: SignIn | undefined
  /** Its Access application, where only this found it: renamed, with its Worker gone. */
  readonly applicationId?: string
  /** The `CI.image`s it holds, of every repository on it. */
  readonly images: ReadonlyArray<LiveImage>
  /** It has the account API token a plain setup creates (containers-token.ts). */
  readonly containersToken?: boolean
}
/** `mfa`: naming who may sign in doesn't make it writable either. */
export type SignIn = { readonly emails: ReadonlyArray<string> } | { readonly unkept: string; readonly mfa?: true }

/** A deploy writes one policy of emails and one for the host's own service token. Access that says
 * anything else would be wider, or gone, after it. */
export const signIn = (application: Application | undefined): SignIn => {
  if (!application) return { unkept: "its Access application wasn't found" }
  const people = (application.policies ?? []).filter(policy => policy.decision === "allow"), others = (application.policies ?? []).filter(policy => policy.decision !== "allow")
  const emails = people.flatMap(policy => (policy.include ?? []).flatMap(rule => rule.email?.email ? [rule.email.email] : []))
  // Alchemy can't write a policy's own MFA rules. It keeps the application's.
  const mfa = (application.policies ?? []).find(policy => Object.values(policy.mfa_config ?? policy.mfaConfig ?? {}).some(value => value !== undefined && value !== null))
  if (mfa) return { unkept: `its Access policy "${mfa.name}" has its own MFA settings`, mfa: true }
  const demands = (policy: Policy) => [
    ...(policy.approval_required || policy.approvalRequired ? ["requires approval"] : []), ...(policy.isolation_required || policy.isolationRequired ? ["requires an isolated browser"] : []),
    ...(policy.purpose_justification_required || policy.purposeJustificationRequired ? ["asks for a reason"] : [])]
  const demanding = (application.policies ?? []).find(policy => demands(policy).length)
  if (demanding) return { unkept: `its Access policy "${demanding.name}" ${demands(demanding).join(" and ")}` }
  const strange = [...people.filter(policy => policy.include?.some(rule => !rule.email?.email)), ...others.filter(policy => policy.decision !== "non_identity" || policy.include?.length !== 1 || !["service_token", "serviceToken"].some(rule => rule in policy.include![0]!)),
    ...(application.policies ?? []).filter(policy => policy.exclude?.length || policy.require?.length)]
  if (strange.length) return { unkept: `its Access policy ${[...new Set(strange.map(policy => `"${policy.name}"`))].join(", ")} has rules other than emails` }
  if (!emails.length) return { unkept: "its Access application lets no one sign in" }
  if (others.length !== 1) return { unkept: `its Access application has ${others.length} policies for service tokens, not one` }
  return { emails: [...new Set(emails)] }
}

/** The live host, for a setup with `env`; no settings when there is no such host yet. `adopt`: go on
 * where a host's Worker is gone. */
export const liveHost = async ({ token, accountId }: Login, name: string, env: Env, adopt = false): Promise<LiveHost> => {
  const get = async <T>(path: string, mayRefuse = false): Promise<T | undefined> => {
    const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${accountId}${path}`, { headers: { authorization: `Bearer ${token}` } })
    if (response.status === 404 || (mayRefuse && response.status === 403)) return undefined
    // Never go on with defaults: that would reset the host.
    if (!response.ok) throw Error(`Could not read ${name}'s current settings, so nothing was changed: Cloudflare API ${path.split("?")[0]} failed with HTTP ${response.status}`)
    return ((await response.json()) as { result: T }).result
  }
  const worker = await get<{ bindings?: ReadonlyArray<Binding> }>(`/workers/scripts/${name}/settings`)
  const bindings = new Map((worker?.bindings ?? []).map(binding => [binding.name, binding]))
  const text = (key: string) => bindings.get(key)?.type === "plain_text" ? bindings.get(key)!.text || undefined : undefined
  const isHost = text("EFFECT_CI_HOST_NAME") === name
  const [versions, applications] = await Promise.all([
    get<ReadonlyArray<{ concurrency?: { limit?: number | null } | null }>>(`/workflows/${name}/versions?per_page=1`),
    // An account that never used Access refuses this: it has no applications.
    get<ReadonlyArray<Application>>("/access/apps?per_page=1000", !isHost),
  ])
  let named = applications?.find(application => application.name === name)
  if (!isHost) {
    // Renamed on Cloudflare: its policy still names the host's own service token.
    if (!named && applications?.length) {
      const token = (await get<ReadonlyArray<{ id: string; name: string }>>("/access/service_tokens?per_page=1000", true))?.find(token => token.name === `${name}-agents`)
      if (token) named = applications.find(application => application.policies?.some(policy => policy.include?.some(rule => rule.service_token?.token_id === token.id)))
    }
    // Setup makes these only once the Worker is up, so a first setup that failed before that leaves none.
    const later = [...(versions?.length ? [`workflow ${name}`] : []),
      ...(applications ?? []).filter(application => [`${name}-bypass`, `${name}-git`, `${name}-events`].includes(application.name ?? "")).map(application => `Access application ${application.name}`)]
    const damaged = [...bindings.keys()].some(key => key.startsWith("EFFECT_CI_"))
    if ((later.length || damaged) && !adopt) {
      const flags = name === "effect-ci" ? "" : ` --name ${name}`
      throw Error(`${damaged ? `Worker ${name} has lost the settings that say it is an Effect CI host` : `Host ${name}'s Worker is gone, and its settings with it`}. Nothing was changed.\n` +
        `What remains:\n${[...(worker ? [`Worker ${name}`] : []), ...later, ...(named ? [`Access application ${named.name}`] : [])].map(part => `  ${part}`).join("\n")}\n` +
        `Remove it, then set the host up again with the settings you want (repositories stay):\n  ci teardown${flags} --yes\n  ci setup${flags}\n` +
        `If it deployed itself from main, put EFFECT_CI_STATE_STORE=cloudflare before both.\nIf teardown finds nothing to remove, set it up over what remains: ci setup${flags} --adopt`)
    }
    // Something of the host is left, but not who could sign in: never guess.
    const access: SignIn | undefined = named ? signIn(named) : later.length || damaged ? { unkept: "its Access application wasn't found" } : undefined
    return { worker: !!worker, settings: {}, version: text("EFFECT_CI_HOST_VERSION"), access, images: [], ...(named?.id && named.name !== name ? { applicationId: named.id } : {}) }
  }
  const audience = text("EFFECT_CI_ACCESS_AUD")
  const images = await liveImages(parseImageList(text("EFFECT_CI_IMAGES")), name, get)
  if (!versions?.length && !env.EFFECT_CI_MAX_RUNS) console.error(`${name}'s limit on concurrent runs couldn't be found: without --max-runs, it goes back to 20.`)
  const fromMain = bindings.has("CLOUDFLARE_TOKEN_ISSUER")
  // Only a host that deploys itself has this one, and its state is in the account's State Store.
  const deploysItself = fromMain && bindings.has("EFFECT_CI_SECRET_HOST_DEPLOY_TOKEN")
  const custom = text("EFFECT_CI_CUSTOM_IMAGE")
  if (!custom && !env.EFFECT_CI_WORKSPACE_IMAGE && !env.EFFECT_CI_DOCKERFILE && text("EFFECT_CI_WORKSPACE_IMAGE") === "workspace")
    console.error(`${name} runs in an image of its own that it doesn't record: without --image or EFFECT_CI_DOCKERFILE, it goes back to the default one.`)
  const settings = Object.fromEntries(Object.entries({
    ...Object.fromEntries(plain.map(key => [key, text(key)])),
    EFFECT_CI_MAX_RUNS: versions?.[0]?.concurrency?.limit ? String(versions[0].concurrency.limit) : undefined,
    EFFECT_CI_WORKSPACE_IMAGE: custom,
    ...(fromMain ? { EFFECT_CI_DEPLOY_FROM_MAIN: "1" } : {}),
    ...(deploysItself ? { EFFECT_CI_SELF_DEPLOY: "1", EFFECT_CI_STATE_STORE: "cloudflare" } : {}),
  }).filter((entry): entry is [string, string] => entry[1] !== undefined))
  // A host deployed before EFFECT_CI_HOST_VERSION names only the CLI its checks run.
  return { worker: true, settings, version: text("EFFECT_CI_HOST_VERSION") ?? text("EFFECT_CI_CLI_VERSION") ?? "",
    access: signIn(applications?.find(application => audience ? application.aud === audience : application.name === name)), images, containersToken: bindings.has("CLOUDFLARE_CONTAINERS_TOKEN") }
}

/** `listed` with what each one starts from: only the live version says that. */
const liveImages = async (listed: ReadonlyArray<Omit<LiveImage, "ref">>, name: string, get: <T>(path: string) => Promise<T | undefined>): Promise<ReadonlyArray<LiveImage>> => {
  if (!listed.length) return []
  // Newest first.
  const deployments = await get<{ deployments?: ReadonlyArray<{ versions?: ReadonlyArray<{ version_id: string; percentage: number }> }> }>(`/workers/scripts/${name}/deployments`)
  const [live] = [...deployments?.deployments?.[0]?.versions ?? []].sort((a, b) => b.percentage - a.percentage)
  const version = live && await get<{ resources?: { script_runtime?: { containers?: ReadonlyArray<{ images?: Record<string, string> }> } } }>(`/workers/scripts/${name}/versions/${live.version_id}`)
  const containers = version?.resources?.script_runtime?.containers
  // Never go on without them: the deploy would drop every image another repository has here.
  if (!containers) throw Error(`Could not read ${name}'s images, so nothing was changed: Cloudflare didn't list the live version's containers`)
  const refs = Object.assign({}, ...containers.map(container => container.images)) as Record<string, string>
  return listed.flatMap(image => refs[image.id] ? [{ ...image, ref: refs[image.id]! }] : [])
}

const parsed = (version: string) => {
  const [, major, minor, patch, before, build] = /^(\d+)\.(\d+)\.(\d+)(?:-([\w.-]+))?(?:\+([\w.-]+))?$/.exec(version) ?? []
  return major === undefined ? undefined : { release: [major, minor, patch], before: before?.split(".") ?? [], build }
}
/** Below 0 when `a` comes before `b`, in semver's order: a prerelease comes before its release. */
const order = (a: ReadonlyArray<string | undefined>, b: ReadonlyArray<string | undefined>): number => {
  for (let index = 0; index < Math.max(a.length, b.length); index++) {
    const [left, right] = [a[index], b[index]]
    if (left === right) continue
    if (left === undefined || right === undefined) return left === undefined ? -1 : 1
    const numbers = [left, right].map(part => /^\d+$/.test(part))
    if (numbers[0] && numbers[1]) return Number(left) - Number(right)
    return numbers[0] !== numbers[1] ? (numbers[0] ? -1 : 1) : left < right ? -1 : 1
  }
  return 0
}

/** Throws unless `own`, the version being deployed, is at least the live host's: an old CLI
 * (pnpm holds back releases less than a day old) or an old commit would replace a newer host.
 * A version deployed from source ends in `+<commit>`. It has commits its release may not, so only a later
 * release replaces it. `live`: undefined for no host, "" for one that doesn't say. */
export const refuseOlder = (env: Env, name: string, live: string | undefined, own: string, kind: "prebuilt" | "source"): void => {
  if (env.EFFECT_CI_ALLOW_OLDER === "1" || live === undefined) return
  const [current, next] = [parsed(live), parsed(own)]
  const thing = kind === "source" ? "commit" : "CLI", flags = name === "effect-ci" ? "" : ` --name ${name}`
  const anyway = kind === "source" ? `:\n  EFFECT_CI_ALLOW_OLDER=1 EFFECT_CI_WORKER_NAME=${name} pnpm exec alchemy deploy --stage ${name} --yes` : ", add --allow-older."
  if (!current || !next) throw Error(`Can't tell whether this ${thing} (${own}) is older than host ${name}, whose version is ${live || "not recorded"}. Nothing was changed.\nTo deploy it anyway${anyway}`)
  const difference = order(next.release, current.release) || (next.before.length && current.before.length ? order(next.before, current.before) : current.before.length - next.before.length)
  const later = current.build !== undefined && kind === "prebuilt"
  if (difference > 0 || (difference === 0 && !later)) return
  const version = live.split("+")[0]!
  // npm installs the newest release; a prerelease only by name.
  const setup = `npm i -g effect-ci${current.before.length ? `@${version}` : ""} && ci setup${flags}${current.build === undefined ? "" : `    # needs a release after ${version}`}`
  const runs = current.build === undefined ? `version ${version}` : `version ${version} with later commits, up to ${current.build}`
  throw Error(`Host ${name} runs ${runs}, and this ${thing} is the older ${own.split("+")[0]}. Nothing was changed.\n` + (kind === "source"
    ? `Deploy a commit that has ${version} or later, or run:\n  ${setup}`
    : `Run this instead, with the same flags:\n  ${setup}`) + `\nTo roll back on purpose${anyway}`)
}

/** Fills in what this setup doesn't name. `EFFECT_CI_DEPLOY_FROM_MAIN=0` (`--no-deploy-from-main`) and
 * `EFFECT_CI_INSTANCE_TYPE=default` turn a setting off. */
export const keepSettings = (env: Env, live: Readonly<Record<string, string>>): void => {
  const off = env.EFFECT_CI_DEPLOY_FROM_MAIN === "0"
  for (const [key, value] of Object.entries(live)) {
    if (env[key] || (off && key === "EFFECT_CI_SELF_DEPLOY") || (key === "EFFECT_CI_WORKSPACE_IMAGE" && env.EFFECT_CI_DOCKERFILE)) continue
    env[key] = value
  }
  if (env.EFFECT_CI_INSTANCE_TYPE === "default") delete env.EFFECT_CI_INSTANCE_TYPE
}

const without = (from: ReadonlyArray<string>, others: ReadonlyArray<string>) =>
  from.filter(email => !others.some(other => other.toLowerCase() === email.toLowerCase()))
const emailList = (text: string | undefined) => (text ?? "").split(",").map(email => email.trim()).filter(Boolean)

/** Who may sign in, for this deploy: the live list, unless `ci setup --email` names one. Any other list
 * (the host's own, for its next deploy of itself) is from before, and would let back in whoever was removed since. */
export const keepOperators = (env: Env, name: string, access: SignIn | undefined): void => {
  const asked = emailList(env.EFFECT_CI_OPERATOR_EMAILS)
  if (access && "unkept" in access && access.mfa) throw Error(`Can't keep who may sign in to ${name} as it is: ${access.unkept}, which a deploy would remove. Nothing was changed.\n` +
    "Set them on the Access application instead, where they stay, and remove them from the policy: Cloudflare dashboard > Zero Trust > Access controls > Applications.")
  if (env.EFFECT_CI_OPERATORS_CHOSEN === "1") {
    if (!asked.length) throw Error("--email needs an address: it names everyone who may sign in. Nothing was changed.")
    return
  }
  if (!access) return
  if ("unkept" in access) throw Error(`Can't keep who may sign in to ${name} as it is: ${access.unkept}. Nothing was changed.\n` +
    `Undo that in the Cloudflare dashboard, or name everyone who may sign in:\n  ci setup${name === "effect-ci" ? "" : ` --name ${name}`} --email <address> --email <address>`)
  const gone = without(asked, access.emails), extra = asked.length ? without(access.emails, asked) : []
  if (gone.length || extra.length) console.error(`Who may sign in to ${name} was changed on Cloudflare, and stays that way: ${access.emails.join(", ")}${gone.length ? `; not let back in: ${gone.join(", ")}` : ""}`)
  env.EFFECT_CI_OPERATOR_EMAILS = access.emails.join(",")
}

/** What `--email` changes, or undefined for nothing. `before`: undefined for a new host. */
const operatorsChange = (before: SignIn | undefined, asked: ReadonlyArray<string>): string | undefined => {
  if (!before) return undefined
  if ("unkept" in before) return `${asked.join(", ")} (before, ${before.unkept})`
  const added = without(asked, before.emails), removed = without(before.emails, asked)
  return added.length || removed.length ? `${asked.join(", ")}${added.length ? `; added ${added.join(", ")}` : ""}${removed.length ? `; removed ${removed.join(", ")} (a session they already have ends within 24 hours)` : ""}` : undefined
}

/** Says which of `emails` have no way to sign in: a new Zero Trust account's only login is Cloudflare's own, for the
 * account's members. */
export const sayWhoCantLogIn = async ({ token, accountId }: Login, name: string, emails: ReadonlyArray<string>): Promise<void> => {
  const get = async <T>(path: string): Promise<ReadonlyArray<T>> => {
    const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${accountId}${path}`, { headers: { authorization: `Bearer ${token}` } })
    if (!response.ok) throw Error(`Cloudflare API ${path.split("?")[0]} failed with HTTP ${response.status}`)
    return ((await response.json()) as { result: ReadonlyArray<T> }).result
  }
  try {
    const [logins, applications] = await Promise.all([
      get<{ id: string; type: string; config?: { restrict_to_account_members?: boolean } }>("/access/identity_providers?per_page=1000"),
      get<{ name?: string; allowed_idps?: ReadonlyArray<string> }>("/access/apps?per_page=1000")])
    const only = applications.find(application => application.name === name)?.allowed_idps
    const usable = logins.filter(login => !only?.length || only.includes(login.id))
    if (!usable.length || !usable.every(login => login.type === "cloudflare" && login.config?.restrict_to_account_members)) return
    const members: string[] = []
    for (let page = 1, size = 50; size === 50; page++) {
      const found = await get<{ status?: string; email?: string; user?: { email?: string } }>(`/members?per_page=50&page=${page}`)
      members.push(...found.filter(member => member.status === "accepted").flatMap(member => member.email ?? member.user?.email ?? []))
      size = found.length
    }
    const outside = without(emails, members)
    if (outside.length) console.error(`Not able to sign in yet: ${outside.join(", ")}. The only way to sign in to ${name} is as a member of this Cloudflare account, and they aren't one.\n` +
      "Invite them to the account, or let them in without it: add the One-time PIN login, which emails a code (Cloudflare dashboard > Zero Trust > Integrations > Identity providers). It becomes a login for the whole account.")
  } catch (error) {
    console.error(`Couldn't check that everyone has a way to sign in to ${name}: ${error instanceof Error ? error.message : String(error)}`)
  }
}

/** After a deploy with `--email`: says who may sign in only once Cloudflare says so too, and throws when it
 * doesn't. `plan`: nothing was deployed. */
export const confirmOperators = async (login: Login, name: string, env: Env, before: SignIn | undefined, options: { readonly plan?: boolean; readonly wait?: number } = {}): Promise<void> => {
  if (env.EFFECT_CI_OPERATORS_CHOSEN !== "1") return
  const asked = emailList(env.EFFECT_CI_OPERATOR_EMAILS), change = operatorsChange(before, asked)
  if (options.plan) { if (change) console.error(`Who may sign in to ${name} would become: ${change}`); return sayWhoCantLogIn(login, name, asked) }
  let now: SignIn = { unkept: "it couldn't be read" }
  for (let attempt = 0; attempt < 5; attempt++) {
    if (attempt) await new Promise(resolve => setTimeout(resolve, options.wait ?? 2000))
    now = (await liveHost(login, name, { EFFECT_CI_MAX_RUNS: "1", EFFECT_CI_WORKSPACE_IMAGE: "1" }).catch(() => undefined))?.access ?? now
    if ("emails" in now && !without(asked, now.emails).length && !without(now.emails, asked).length) {
      if (change) console.error(`Who may sign in to ${name} is now: ${change}`)
      return sayWhoCantLogIn(login, name, asked)
    }
  }
  const wrong = "unkept" in now ? [now.unkept] : [...without(now.emails, asked).map(email => `${email} still can`), ...without(asked, now.emails).map(email => `${email} still can't`)]
  throw Error(`The host was deployed, but who may sign in to ${name} is not what you asked for: ${wrong.join(", ")}. Run the same command again, or change it in the Cloudflare dashboard.`)
}
