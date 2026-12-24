// The deployment state is the only record of what is a host's own, and a name in it is no proof: someone may have deleted the
// thing and made another by that name. Setup and teardown go on only when everything by the host's names is shown to be its
// own, by what Cloudflare gave it when it was made. Alchemy alone doesn't do this. It finds Workers, buckets and Workflows by name.
import { applicationIds, bucketRule, type HostRecord } from "./host-record.ts"
import { hostImageRepositories, registry, registryCatalog, registryCredential, tagsOf } from "./src/host-images.ts"
import { snapshotsOf } from "./src/snapshot-sweep.ts"
import { deploymentOf, hostTag, newest, notAnApp } from "./src/deployed-apps.ts"

type Login = { readonly token: string; readonly accountId: string }
type Op = "setup" | "teardown"
interface Named { readonly id: string; readonly name?: string; readonly domain?: string }
/** One thing in the account. `still`: what it can do or cost if it stays. */
export interface Found { readonly what: string; readonly still: string; readonly ours: boolean }

const flags = (host: string) => ` --name ${host}`
const nothingChanged = (op: Op) => `Nothing was ${op === "setup" ? "changed" : "deleted"}.`

type None = (status: number, code: number | undefined) => boolean
const never: None = () => false
/** `scope`: `/accounts/<id>` or `/user`. A list is read to its last page. */
const reader = (login: Login, trouble: string) => async <T>(path: string, none: None = never, scope = `/accounts/${login.accountId}`): Promise<T | undefined> => {
  const all: Array<unknown> = []
  for (let page = 1; ; page++) {
    const response = await fetch(`https://api.cloudflare.com/client/v4${scope}${path}${page > 1 ? `&page=${page}` : ""}`, { headers: { authorization: `Bearer ${login.token}` } })
    const body = await response.json().catch(() => ({})) as { result?: T; errors?: ReadonlyArray<{ code?: number }>; result_info?: { total_pages?: number } }
    if (!response.ok) {
      if (response.status === 404 || none(response.status, body.errors?.[0]?.code)) return undefined
      throw Error(`${trouble}: Cloudflare API ${path.split("?")[0]} failed with HTTP ${response.status}`)
    }
    if (!Array.isArray(body.result) || !path.includes("per_page=")) return body.result
    all.push(...body.result)
    if (page >= (body.result_info?.total_pages ?? 1)) return all as T
  }
}

/** What the account has under the names `host` uses, one of a kind each, and whether it is this host's own:
 * the Worker, when it was deployed with the Access application in the state, or has the id there; the bucket and the Workflows, when they are that
 * Worker's or have an id of their own in the state; Access applications and the service token by id. */
export const hostThings = async (login: Login, host: string, record: HostRecord, op: Op) => {
  const get = reader(login, `Could not tell what the account already has. ${nothingChanged(op)}`)
  // An account that never used Access refuses these two: it has none.
  const noAccess: None = status => status === 403, known = (id: string | undefined) => id !== undefined && record.ids.includes(id)
  // R2 is off (10042), or CI's token can't read it yet: this deploy makes no bucket either.
  const noBucket: None = (status, code) => code === 10042 || (process.env.CI === "true" && (status === 401 || status === 403))
  const [worker, bucket, applications = [], tokens = [], ...workflows] = await Promise.all([
    get<{ bindings?: ReadonlyArray<{ name: string; type: string; text?: string; bucket_name?: string }> }>(`/workers/scripts/${host}/settings`),
    get<{ creation_date?: string }>(`/r2/buckets/${host}-cache`, noBucket),
    get<ReadonlyArray<Named>>("/access/apps?per_page=1000", noAccess), get<ReadonlyArray<Named>>("/access/service_tokens?per_page=1000", noAccess),
    ...[host, `${host}-push`].map(name => get<{ id: string; script_name?: string }>(`/workflows/${name}`)),
  ])
  const audience = worker?.bindings?.find(binding => binding.name === "EFFECT_CI_ACCESS_AUD" && binding.type === "plain_text")?.text
  // Until a first setup has uploaded the host itself, its Worker is a placeholder without the audience: Cloudflare's own id of it says whose.
  const workerId = async () => (await get<ReadonlyArray<{ id: string; tag?: string }>>("/workers/scripts"))?.find(({ id }) => id === host)?.tag
  const workerIsOurs = worker !== undefined && (audience !== undefined ? record.audiences.includes(audience) : known(await workerId()))
  const bucketIsOurs = async () => {
    // A binding is a name: someone may have made another bucket by it since. It counts only where the state has nothing better.
    if (!record.bucketRules.length && !record.tearingDown && workerIsOurs && worker!.bindings!.some(binding => binding.type === "r2_bucket" && binding.bucket_name === `${host}-cache`)) return true
    if (record.tearingDown?.bucket !== undefined && record.tearingDown.bucket === bucket?.creation_date) return true
    return (await rulesOf(get, host)).some(id => [...record.bucketRules, ...record.ids.map(bucketRule)].includes(id))
  }
  // The host's runs push these, and only its Worker says so. A repository without images is as good as none.
  const images = registry(login.accountId, host), runImagesAreOurs = workerIsOurs || record.tearingDown !== undefined
  const pushed = await tagsOf(images.repository, await registryCredential(images, login.token, ["pull"]))
  const gitPath = new RegExp(`^${host}\\.[^./]+\\.workers\\.dev/git$`)
  const isGit = (application: Named) => gitPath.test(application.domain ?? "")
  const access = (application: Named, what: string): Found => ({ what, still: "costs nothing, and may still guard an address", ours: known(application.id) })
  const things: ReadonlyArray<Found> = [
    ...worker ? [{ what: `Worker ${host}`, still: "still answers at its address, with everything it may do", ours: workerIsOurs }] : [],
    ...bucket ? [{ what: `R2 bucket ${host}-cache`, still: "what is stored in it costs money", ours: await bucketIsOurs() }] : [],
    ...tokens.filter(token => token.name === `${host}-agents`).map(token => ({ what: `Access service token ${host}-agents`, still: "still signs in wherever Access lets it", ours: known(token.id) })),
    ...applications.filter(application => !isGit(application) && (application.name === host || known(application.id))).map(application => access(application, `Access application ${host}`)),
    ...applications.filter(isGit).map(application => access(application, `Access application for ${host}'s /git`)),
    ...workflows.flatMap((workflow, index) => workflow ? [{ what: `Workflow ${host}${index ? "-push" : ""}`, still: "costs nothing without its Worker", ours: workerIsOurs && workflow.script_name === host || known(workflow.id) }] : []),
    ...pushed.length ? [{ what: `Container images ${host}-ci-images`, still: "storing them costs money above the plan's limit", ours: runImagesAreOurs }] : [],
  ]
  // A host someone else set up, or this one without its state.
  const anothersHost = !workerIsOurs && !!worker?.bindings?.some(binding => binding.name === "EFFECT_CI_HOST_NAME" && binding.text === host)
  return { things, runImagesAreOurs, workerIsOurs, anothersHost, bucketMade: bucket?.creation_date }
}

/** The Container applications of a Worker shown to be the host's. The state misses one that a setup stopped on. */
export const workerContainers = async (login: Login, host: string): Promise<HostRecord["containers"]> => {
  const get = reader(login, `Could not look for the host's Containers. ${nothingChanged("teardown")}`)
  const [namespaces = [], applications = []] = await Promise.all([get<ReadonlyArray<{ id: string; script?: string }>>("/workers/durable_objects/namespaces?per_page=1000"),
    get<ReadonlyArray<{ id: string; name: string; durable_objects?: { namespace_id?: string } }>>("/containers/applications")])
  const own = new Set(namespaces.filter(({ script }) => script === host).map(({ id }) => id))
  return applications.filter(({ durable_objects }) => own.has(durable_objects?.namespace_id ?? "")).map(({ id, name }) => ({ id, name }))
}

const rulesOf = async (get: ReturnType<typeof reader>, host: string): Promise<ReadonlyArray<string>> =>
  ((await get<{ rules?: ReadonlyArray<{ id?: string }> }>(`/r2/buckets/${host}-cache/lifecycle`))?.rules ?? []).flatMap(({ id }) => id === undefined ? [] : [id])
/** The ids of the lifecycle rules the task cache's bucket has now. */
export const cacheRules = (login: Login, host: string) => rulesOf(reader(login, `Could not look at the bucket ${host}-cache. ${nothingChanged("teardown")}`), host)

/** The host's images that its record has lost: an earlier version of its Worker started Containers from them. Only for a Worker shown
 * to be the host's. The name alone is no proof: an image that no version names is left, and said to be. */
export const workerImages = async (login: Login, host: string, record: HostRecord): Promise<HostRecord["containers"]> => {
  const get = reader(login, `Could not look for the host's images. ${nothingChanged("teardown")}`), at = `/workers/scripts/${host}/versions`
  const catalog = await registryCatalog(await registryCredential({ host: "registry.cloudflare.com", accountId: login.accountId, repository: "" }, login.token, ["pull"]))
  const unknown = new Set(hostImageRepositories(login.accountId, host, catalog).map(repository => repository.slice(login.accountId.length + 1))
    .filter(name => name !== `${host}-ci-images` && !record.containers.some(container => container.name === name)))
  const found: Array<{ id: string; name: string }> = []
  for (let page = 1; unknown.size; page++) {
    const { items = [] } = await get<{ items?: ReadonlyArray<{ id: string }> }>(`${at}?per_page=100&page=${page}`) ?? {}
    for (let index = 0; index < items.length && unknown.size; index += 10) {
      const versions = await Promise.all(items.slice(index, index + 10).map(({ id }) => get<{ resources?: { script_runtime?: { containers?: ReadonlyArray<{ images?: Record<string, string> }> } } }>(`${at}/${id}`)))
      for (const ref of versions.flatMap(version => version?.resources?.script_runtime?.containers ?? []).flatMap(({ images = {} }) => Object.values(images))) {
        const [, name = ""] = new RegExp(`^registry\\.cloudflare\\.com/${login.accountId}/([^/@:]+)[@:]`).exec(ref) ?? []
        if (unknown.delete(name)) found.push({ id: "", name })
      }
    }
    if (items.length < 100) break
  }
  return found
}

/** Deletes a Container application of the host's that the state didn't have, if it's still there. */
export const deleteContainers = async (login: Login, ids: ReadonlyArray<string>): Promise<void> => {
  for (const id of ids) {
    const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${login.accountId}/containers/applications/${id}`, { method: "DELETE", headers: { authorization: `Bearer ${login.token}` } })
    if (!response.ok && response.status !== 404) throw Error(`Could not delete Container application ${id}: Cloudflare API failed with HTTP ${response.status}`)
  }
}

const tokenPowers = { containers: "still starts Containers in this account and deletes their images", issuer: "still makes API tokens with any of your permissions", deploy: "still changes Workers, Access, R2 and Containers in this account" }

/** What else has a host's name in it: any number of a name can exist, so these are in no one's way. Its API tokens, Container
 * applications, images and their snapshots. (A long host name isn't whole in an application's: one of those is found only through its Worker.) */
export const otherThings = async (login: Login, host: string, record: HostRecord): Promise<ReadonlyArray<Found>> => {
  const get = reader(login, "Could not look for what is left"), known = (id: string) => record.ids.includes(id)
  const unseen: Array<Found> = []
  const tokensOf = async (scope: "account" | "user", made: ReadonlyArray<string>) => {
    const refused: None = status => {
      if (status !== 401 && status !== 403) return false
      if (made.some(fqn => record.names.includes(fqn))) unseen.push({ what: `${scope === "user" ? "User" : "Account"} API tokens called effect-ci ${host} …`, still: "this login can't list them, so look in the Cloudflare dashboard", ours: false })
      return true
    }
    return await get<ReadonlyArray<Named>>("/tokens?per_page=50", refused, scope === "user" ? "/user" : undefined) ?? []
  }
  const credential = await registryCredential({ host: "registry.cloudflare.com", accountId: login.accountId, repository: "" }, login.token, ["push", "pull"])
  const [accountTokens, userTokens, containers = [], catalog] = await Promise.all([
    tokensOf("account", ["ContainersToken"]), tokensOf("user", ["TokenIssuer", "DeployToken"]), get<ReadonlyArray<Named>>("/containers/applications"), registryCatalog(credential)])
  const ourContainer = (id: string) => record.containers.some(container => container.id === id)
  // As Alchemy names them. Whole: `shop` is never `my-shop`.
  const named = new RegExp(`^effectci-(?:workspacecontainer-containers|workspace|docker|image-[0-9a-f]{12})-${host}-[a-z0-9]{8,40}$`)
  const applications = containers.filter(({ id, name = "" }) => ourContainer(id) || named.test(name))
  const repositories = [...new Set([...hostImageRepositories(login.accountId, host, catalog), ...record.containers.map(({ name }) => `${login.accountId}/${name}`).filter(repository => catalog.includes(repository))])]
    .filter(repository => repository !== `${login.accountId}/${host}-ci-images`)
  const images = (await Promise.all(repositories.map(async repository => (await tagsOf(repository, credential)).map(tag => ({ what: `Container image ${repository.slice(login.accountId.length + 1)}:${tag}`,
    still: "storing it costs money above the plan's limit", ours: record.containers.some(({ name }) => repository === `${login.accountId}/${name}`) }))))).flat()
  const snapshots = await snapshotsOf(login, applicationIds([...record.containers, ...applications.map(({ id, name = "" }) => ({ id, name }))])), ours = snapshots.filter(snapshot => ourContainer(snapshot.application_id)).length
  return [
    ...[...accountTokens, ...userTokens].flatMap(token => Object.entries(tokenPowers).flatMap(([kind, still]) => token.name === `effect-ci ${host} ${kind}` ? [{ what: `API token ${token.name} (${token.id})`, still, ours: known(token.id) }] : [])),
    ...unseen,
    ...applications.map(({ id, name }) => ({ what: `Container application ${name} (${id})`, still: "costs nothing while it runs no Container", ours: ourContainer(id) })),
    ...images,
    ...[[ours, true], [snapshots.length - ours, false]].flatMap(([count, own]) => count ? [{ what: `${count} Container snapshots`, still: "storing them costs money", ours: own as boolean }] : []),
  ]
}

/** Throws unless everything found by the host's names is the host's own. `origin`: where the account serves it. */
export const refuseTaken = (login: Login, host: string, record: HostRecord, found: { readonly things: ReadonlyArray<Found>; readonly anothersHost: boolean }, op: Op, origin?: string): void => {
  const others = found.things.filter(({ ours }) => !ours)
  if (!others.length) return
  const list = others.map(({ what }) => `  ${what}`).join("\n"), here = `Cloudflare account ${login.accountId}`
  const lost = `If its state is lost, or a setup stopped while it was making one of them, delete by hand what you know is the host's.`
  if (op === "setup") throw Error(`${here} already has these, and the state of host ${host} (${stateIn()}) doesn't show that they are the host's: setup would take them over. ${nothingChanged(op)}\n` +
    `${list}\n${found.anothersHost && origin ? `${host} is an Effect CI host already. If it is this project's, sign in to it, then push:\n  ci login ${origin}\n  ci push\nTo update it, run setup on the computer that set it up. For another host, give it a name:\n  ci setup --name <host>\n`
      : `Give the host another name:\n  ci setup --name <host>\nOr, if this host was set up on another computer, run setup there. `}${lost}`)
  throw Error((record.names.length || record.tearingDown
    ? `The state of host ${host} (${stateIn()}) doesn't show that these are the host's, in ${here}: someone may have made them since. ${nothingChanged(op)}\n`
    : `There is no state for host ${host} (${stateIn()}), so nothing shows whose these are in ${here}. ${nothingChanged(op)}\n`) +
    `${list}\nIf the host was set up on another computer, run this there:\n  ci teardown${flags(host)}\n${lost}`)
}

/** Setup would build on what a teardown is taking away. `record`'s things are all the host's own: teardown is safe. */
export const refuseHalfGone = (host: string, record: HostRecord): void => {
  if (record.tearingDown) throw Error(`A teardown of host ${host} stopped before it was done. Nothing was changed. Finish it first:\n  ci teardown${flags(host)} --yes`)
}

const stateIn = () => process.env.EFFECT_CI_STATE_STORE === "cloudflare" ? "in the account's State Store" : "on this computer"

/** A live site the host's runs deployed (src/deployed-apps.ts). `proven`: the host made it and made its last deployment;
 * otherwise `why` not, and teardown only names it. */
export interface App { readonly name: string; readonly proven: boolean; readonly why?: string; readonly durableObjects: number }

/** The Workers that carry this host's mark. Only those can be the host's: a Worker someone made under the same name has none. */
export const hostApps = async (login: Login, host: string): Promise<ReadonlyArray<App>> => {
  const get = reader(login, "Could not look for the sites the host deployed")
  const scripts = await get<ReadonlyArray<{ id: string; tags?: ReadonlyArray<string> | null }>>("/workers/scripts") ?? []
  const marked = scripts.filter(({ id, tags }) => id !== host && !notAnApp(id) && tags?.includes(hostTag(host)))
  if (!marked.length) return []
  const namespaces = await get<ReadonlyArray<{ script?: string }>>("/workers/durable_objects/namespaces?per_page=1000") ?? []
  return Promise.all(marked.map(async ({ id, tags }) => {
    const why = await notProven(get, host, id, tags ?? [])
    return { name: id, proven: !why, ...why ? { why } : {}, durableObjects: namespaces.filter(({ script }) => script === id).length }
  }))
}

/** Right before a site is deleted: why it no longer is the host's, read again; undefined if it still is. */
export const appChanged = async (login: Login, host: string, name: string): Promise<string | undefined> => {
  const get = reader(login, `Could not look at live site ${name} again`)
  const settings = await get<{ tags?: ReadonlyArray<string> | null }>(`/workers/scripts/${encodeURIComponent(name)}/script-settings`)
  if (!settings) return "it is gone already"
  const tags = settings.tags ?? []
  return tags.includes(hostTag(host)) ? notProven(get, host, name, tags) : "it no longer carries the host's mark"
}

const notProven = async (get: ReturnType<typeof reader>, host: string, name: string, tags: ReadonlyArray<string>): Promise<string | undefined> => {
  const made = deploymentOf(tags), live = newest((await get<{ deployments?: ReadonlyArray<{ id?: string; created_on?: string }> }>(`/workers/scripts/${encodeURIComponent(name)}/deployments`))?.deployments ?? [])
  return !made ? "no deployment of the host's is recorded on it" : made !== live ? "deployed by someone else after the host's last deploy" : undefined
}
