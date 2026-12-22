// What a deployed host is set to, read from the host itself. `ci setup` and `deploy host` describe the
// whole host each time, so a setting this one doesn't name keeps the host's value, not the default.
// Read from Cloudflare, not the deploy's state: any computer, and the host's own deploy, sees the same.

type Env = Record<string, string | undefined>
type Login = { readonly token: string; readonly accountId: string }
interface Binding { readonly name: string; readonly type: string; readonly text?: string }
interface Rule { readonly email?: { readonly email?: string } }
interface Policy { readonly name?: string; readonly decision?: string; readonly include?: ReadonlyArray<Rule>; readonly exclude?: ReadonlyArray<unknown>; readonly require?: ReadonlyArray<unknown> }
interface Application { readonly name?: string; readonly aud?: string; readonly policies?: ReadonlyArray<Policy> }

/** Settings the Worker holds as plain text under the name setup reads them by. */
const plain = ["EFFECT_CI_INSTANCE_TYPE", "EFFECT_CI_RUN_CONTAINERS", "EFFECT_CI_MAX_CONTAINERS", "EFFECT_CI_DEPLOY_REFS",
  "EFFECT_CI_PROJECT_ROOT", "EFFECT_CI_ARTIFACTS_NAMESPACE", "EFFECT_CI_STATE_STORE"]

export interface LiveHost {
  /** The variables setup reads. */
  readonly settings: Readonly<Record<string, string>>
  /** The effect-ci version that deployed it. */
  readonly version: string | undefined
  /** Who may sign in now, or why setup can't write the same access again. Undefined: a new host. */
  readonly access: SignIn | undefined
}
export type SignIn = { readonly emails: ReadonlyArray<string> } | { readonly unkept: string }

/** A deploy writes one policy of emails and one for the host's own service token. Access that says
 * anything else would be wider, or gone, after it. */
export const signIn = (application: Application | undefined): SignIn => {
  if (!application) return { unkept: "its Access application wasn't found" }
  const people = (application.policies ?? []).filter(policy => policy.decision === "allow"), others = (application.policies ?? []).filter(policy => policy.decision !== "allow")
  const emails = people.flatMap(policy => (policy.include ?? []).flatMap(rule => rule.email?.email ? [rule.email.email] : []))
  const strange = [...people.filter(policy => policy.include?.some(rule => !rule.email?.email)), ...others.filter(policy => policy.decision !== "non_identity" || policy.include?.length !== 1),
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
  const named = applications?.find(application => application.name === name)
  if (!isHost) {
    // Setup makes these only once the Worker is up, so a first setup that failed before that leaves none.
    const later = [...(versions?.length ? [`workflow ${name}`] : []),
      ...(applications ?? []).filter(application => [`${name}-bypass`, `${name}-git`, `${name}-events`].includes(application.name ?? "")).map(application => `Access application ${application.name}`)]
    const damaged = [...bindings.keys()].some(key => key.startsWith("EFFECT_CI_"))
    if ((later.length || damaged) && !adopt) {
      const flags = name === "effect-ci" ? "" : ` --name ${name}`
      throw Error(`${damaged ? `Worker ${name} has lost the settings that say it is an Effect CI host` : `Host ${name}'s Worker is gone, and its settings with it`}. Nothing was changed.\n` +
        `What remains:\n${[...(worker ? [`Worker ${name}`] : []), ...later, ...(named ? [`Access application ${name}`] : [])].map(part => `  ${part}`).join("\n")}\n` +
        `Remove it, then set the host up again with the settings you want (repositories stay):\n  ci teardown${flags} --yes\n  ci setup${flags}\n` +
        `If it deployed itself from main, put EFFECT_CI_STATE_STORE=cloudflare before both.\nIf teardown finds nothing to remove, set it up over what remains: ci setup${flags} --adopt`)
    }
    return { settings: {}, version: undefined, access: named && signIn(named) }
  }
  const audience = text("EFFECT_CI_ACCESS_AUD")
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
  return { settings, version: text("EFFECT_CI_HOST_VERSION") ?? text("EFFECT_CI_CLI_VERSION"),
    access: signIn(applications?.find(application => audience ? application.aud === audience : application.name === name)) }
}

const release = (version: string) => /^(\d+)\.(\d+)\.(\d+)/.exec(version)?.slice(1).map(Number)

/** Throws when `own`, the version being deployed, is older than the live host's: an old CLI
 * (pnpm holds back releases less than a day old) or an old commit would replace a newer host. */
export const refuseOlder = (env: Env, name: string, live: string | undefined, own: string, kind: "prebuilt" | "source"): void => {
  const [current, next] = [live && release(live), release(own)]
  if (env.EFFECT_CI_ALLOW_OLDER === "1" || !current || !next) return
  const differs = next.findIndex((part, index) => part !== current[index])
  if (differs === -1 || next[differs]! > current[differs]!) return
  const version = current.join(".")
  const setup = `npx -y effect-ci@${version} setup${name === "effect-ci" ? "" : ` --name ${name}`}`
  throw Error(`Host ${name} runs version ${version}, and this ${kind === "source" ? "commit" : "CLI"} is the older ${next.join(".")}. Nothing was changed.\n` + (kind === "source"
    ? `Deploy a commit that has ${version} or later, or run:\n  ${setup}\nTo roll back on purpose:\n  EFFECT_CI_ALLOW_OLDER=1 EFFECT_CI_WORKER_NAME=${name} pnpm exec alchemy deploy --stage ${name} --yes`
    : `Run this instead, with the same flags:\n  ${setup}\nTo roll back on purpose, add --allow-older.`))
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

/** Who may sign in, for this deploy: the live list, unless `ci setup --email` names one. Any other list
 * (the host's own, for its next deploy of itself) is from before, and would let back in whoever was removed since. */
export const keepOperators = (env: Env, name: string, access: SignIn | undefined): void => {
  if (!access) return
  const asked = (env.EFFECT_CI_OPERATOR_EMAILS ?? "").split(",").map(email => email.trim()).filter(Boolean)
  const without = (from: ReadonlyArray<string>, others: ReadonlyArray<string>) =>
    from.filter(email => !others.some(other => other.toLowerCase() === email.toLowerCase()))
  if (env.EFFECT_CI_OPERATORS_CHOSEN === "1") {
    if ("unkept" in access) return console.error(`Who may sign in to ${name} becomes: ${asked.join(", ")} (now, ${access.unkept})`)
    const [added, removed] = [without(asked, access.emails), without(access.emails, asked)]
    if (added.length || removed.length) console.error(`Who may sign in to ${name} becomes: ${asked.join(", ")}${added.length ? `; added ${added.join(", ")}` : ""}${removed.length ? `; removed ${removed.join(", ")}` : ""}`)
    return
  }
  if ("unkept" in access) throw Error(`Can't keep who may sign in to ${name} as it is: ${access.unkept}. Nothing was changed.\n` +
    `Undo that in the Cloudflare dashboard, or name everyone who may sign in:\n  ci setup${name === "effect-ci" ? "" : ` --name ${name}`} --email <address> --email <address>`)
  const gone = without(asked, access.emails), extra = asked.length ? without(access.emails, asked) : []
  if (gone.length || extra.length) console.error(`Who may sign in to ${name} was changed on Cloudflare, and stays that way: ${access.emails.join(", ")}${gone.length ? `; not let back in: ${gone.join(", ")}` : ""}`)
  env.EFFECT_CI_OPERATOR_EMAILS = access.emails.join(",")
}
