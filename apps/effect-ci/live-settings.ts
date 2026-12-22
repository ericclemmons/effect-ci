// What a deployed host is set to, read from the host itself. `ci setup` and `deploy host` describe the
// whole host each time, so a setting this one doesn't name keeps the host's value, not the default.
// Read from Cloudflare, not the deploy's state: any computer, and the host's own deploy, sees the same.

import { signIn, type Application, type SignIn } from "./sign-in.ts"
import { parseImageList, type LiveImage } from "./workflow-images.ts"

type Env = Record<string, string | undefined>
type Login = { readonly token: string; readonly accountId: string }
interface Binding { readonly name: string; readonly type: string; readonly text?: string }
/** Settings the Worker holds as plain text under the name setup reads them by. */
const plain = ["EFFECT_CI_INSTANCE_TYPE", "EFFECT_CI_RUN_CONTAINERS", "EFFECT_CI_MAX_CONTAINERS", "EFFECT_CI_DEPLOY_REFS",
  "EFFECT_CI_PROJECT_ROOT", "EFFECT_CI_ARTIFACTS_NAMESPACE", "EFFECT_CI_STATE_STORE", "EFFECT_CI_FIRST_BUDGET", "EFFECT_CI_DEPENDENCY_IMAGES"]

export interface LiveHost {
  /** The variables setup reads. */
  readonly settings: Readonly<Record<string, string>>
  /** The effect-ci version that deployed it. */
  /** Undefined: no host. "": one that doesn't say. */
  readonly version: string | undefined
  /** Who may sign in now, or why setup can't write the same access again. Undefined: a new host. */
  readonly access: SignIn | undefined
  /** The `CI.image`s it holds, of every repository on it. */
  readonly images: ReadonlyArray<LiveImage>
  /** It has the account API token a plain setup creates (containers-token.ts). */
  readonly containersToken?: boolean
  /** Why setup can't go on: the host's Worker, or its settings, are gone and other things of it aren't. It advises
   * teardown: throw it only once nothing by the host's names is anyone else's. */
  readonly broken?: Error
}
/** The live host, for a setup with `env`; no settings when there is no such host yet. */
export const liveHost = async ({ token, accountId }: Login, name: string, env: Env): Promise<LiveHost> => {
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
    let broken: Error | undefined
    if (later.length || damaged) {
      const flags = name === "effect-ci" ? "" : ` --name ${name}`
      broken = Error(`${damaged ? `Worker ${name} has lost the settings that say it is an Effect CI host` : `Host ${name}'s Worker is gone, and its settings with it`}. Nothing was changed.\n` +
        `What remains:\n${[...(worker ? [`Worker ${name}`] : []), ...later, ...(named ? [`Access application ${named.name}`] : [])].map(part => `  ${part}`).join("\n")}\n` +
        `Remove it, then set the host up again with the settings you want (repositories stay):\n  ci teardown${flags} --yes\n  ci setup${flags}\n` +
        `If it deployed itself from main, put EFFECT_CI_STATE_STORE=cloudflare before both.\nIf teardown finds no state for it, delete by hand what you know is the host's, then run ci setup${flags}`)
    }
    // Something of the host is left, but not who could sign in: never guess.
    const access: SignIn | undefined = named ? signIn(named, accountId) : later.length || damaged ? signIn(undefined, accountId) : undefined
    return { settings: {}, version: text("EFFECT_CI_HOST_VERSION"), access, images: [], ...(broken ? { broken } : {}) }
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
    // What every host was given before its default was each repository's own default branch.
    ...(text("EFFECT_CI_DEPLOY_REFS") === "refs/heads/main" ? { EFFECT_CI_DEPLOY_REFS: undefined } : {}),
    EFFECT_CI_MAX_RUNS: versions?.[0]?.concurrency?.limit ? String(versions[0].concurrency.limit) : undefined,
    EFFECT_CI_WORKSPACE_IMAGE: custom,
    ...(fromMain ? { EFFECT_CI_DEPLOY_FROM_MAIN: "1" } : {}),
    ...(deploysItself ? { EFFECT_CI_SELF_DEPLOY: "1", EFFECT_CI_STATE_STORE: "cloudflare" } : {}),
  }).filter((entry): entry is [string, string] => entry[1] !== undefined))
  // A host deployed before EFFECT_CI_HOST_VERSION names only the CLI its checks run.
  return { settings, version: text("EFFECT_CI_HOST_VERSION") ?? text("EFFECT_CI_CLI_VERSION") ?? "",
    access: signIn(applications?.find(application => audience ? application.aud === audience : application.name === name), accountId), images, containersToken: bindings.has("CLOUDFLARE_CONTAINERS_TOKEN") }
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

/** Whether a run of host `name` that isn't this deploy's own may still start a Container from an image of its
 * workflow's. `true` too when Cloudflare doesn't say. */
export const runsInProgress = async ({ token, accountId }: Login, name: string, env: Env): Promise<boolean> => {
  const get = async <T>(path: string): Promise<T | undefined> => {
    const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${accountId}/workflows/${name}/instances${path}`, { headers: { authorization: `Bearer ${token}` } }).catch(() => undefined)
    return response?.ok ? (await response.json() as { result?: T }).result : undefined
  }
  const page = 50, list = (status: string) => get<ReadonlyArray<{ readonly id: string }>>(`?status=${status}&per_page=${page}`)
  const [active, held] = await Promise.all([["queued", "running"], ["paused", "waiting", "waitingForPause"]].map(async statuses => (await Promise.all(statuses.map(list)))))
  // A host's own deploy is a step of a run.
  const own = env.EFFECT_CI_HOST_NAME === name ? 1 : 0
  if (active!.some(runs => !runs) || active!.flat().length > own || held!.some(runs => !runs || runs.length === page)) return true
  // One that waits for an approval may do so for months. Its steps name the image it is in.
  const steps = await Promise.all(held!.flatMap(runs => runs ?? []).map(({ id }) => get<object>(`/${encodeURIComponent(id)}`)))
  return steps.some(run => !run || /image-[0-9a-f]{12}|CI_IMAGE_REQUIRED/.test(JSON.stringify(run)))
}
