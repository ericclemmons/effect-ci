// What a deployed host is set to, read from the host itself. `ci setup` and `deploy host` describe the
// whole host each time, so a setting this one doesn't name keeps the host's value, not the default.
// Read from Cloudflare, not the deploy's state: any computer, and the host's own deploy, sees the same.

type Env = Record<string, string | undefined>
type Login = { readonly token: string; readonly accountId: string }
interface Binding { readonly name: string; readonly type: string; readonly text?: string }

/** Settings the Worker holds as plain text under the name setup reads them by. */
const plain = ["EFFECT_CI_INSTANCE_TYPE", "EFFECT_CI_RUN_CONTAINERS", "EFFECT_CI_MAX_CONTAINERS", "EFFECT_CI_DEPLOY_REFS",
  "EFFECT_CI_PROJECT_ROOT", "EFFECT_CI_ARTIFACTS_NAMESPACE", "EFFECT_CI_STATE_STORE"]

export interface LiveHost {
  /** The variables setup reads. */
  readonly settings: Readonly<Record<string, string>>
  /** The effect-ci version that deployed it. */
  readonly version: string | undefined
}

/** The live host, for a setup with `env`; undefined when there is no such host yet. */
export const liveHost = async ({ token, accountId }: Login, name: string, env: Env): Promise<LiveHost | undefined> => {
  const get = async <T>(path: string): Promise<T | undefined> => {
    const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${accountId}${path}`, { headers: { authorization: `Bearer ${token}` } })
    if (response.status === 404) return undefined
    // Never go on with defaults: that would reset the host.
    if (!response.ok) throw Error(`Could not read ${name}'s current settings, so nothing was changed: Cloudflare API ${path.split("?")[0]} failed with HTTP ${response.status}`)
    return ((await response.json()) as { result: T }).result
  }
  const worker = await get<{ bindings?: ReadonlyArray<Binding> }>(`/workers/scripts/${name}/settings`)
  const bindings = new Map((worker?.bindings ?? []).map(binding => [binding.name, binding]))
  const text = (key: string) => bindings.get(key)?.type === "plain_text" ? bindings.get(key)!.text || undefined : undefined
  if (text("EFFECT_CI_HOST_NAME") !== name) return undefined
  const [versions, applications] = await Promise.all([
    get<ReadonlyArray<{ concurrency?: { limit?: number | null } | null }>>(`/workflows/${name}/versions?per_page=1`),
    get<ReadonlyArray<{ name?: string; policies?: ReadonlyArray<{ name?: string; include?: ReadonlyArray<{ email?: { email?: string } }> }> }>>("/access/apps?per_page=1000"),
  ])
  const operators = applications?.find(application => application.name === name)?.policies?.find(policy => policy.name === "operators")
    ?.include?.flatMap(rule => rule.email?.email ? [rule.email.email] : []) ?? []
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
    EFFECT_CI_OPERATOR_EMAILS: operators.join(",") || undefined,
    ...(fromMain ? { EFFECT_CI_DEPLOY_FROM_MAIN: "1" } : {}),
    ...(deploysItself ? { EFFECT_CI_SELF_DEPLOY: "1", EFFECT_CI_STATE_STORE: "cloudflare" } : {}),
  }).filter((entry): entry is [string, string] => entry[1] !== undefined))
  // A host deployed before EFFECT_CI_HOST_VERSION names only the CLI its checks run.
  return { settings, version: text("EFFECT_CI_HOST_VERSION") ?? text("EFFECT_CI_CLI_VERSION") }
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
  const setup = `pnpx effect-ci@${version} setup${name === "effect-ci" ? "" : ` --name ${name}`}`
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
