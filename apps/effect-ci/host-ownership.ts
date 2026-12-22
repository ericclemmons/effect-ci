// The deployment state is the only record of what is a host's own. Setup takes over nothing else: what already has a name
// the host would use, and isn't in the state, stops it before any change. Alchemy alone doesn't do this. It asks only
// when a provider's `read` says a thing isn't ours, which those for R2 buckets and Access service tokens never do.
import type { HostRecord } from "./host-record.ts"
import { registry, registryCredential, tagsOf } from "./src/host-images.ts"

type Login = { readonly token: string; readonly accountId: string }
interface Named { readonly id: string; readonly name?: string; readonly domain?: string }

const flags = (host: string) => ` --name ${host}`

/** What the account has under a name `host` uses, and the state doesn't hold. */
export const notInState = async (login: Login, host: string, record: HostRecord, op: "setup" | "teardown"): Promise<ReadonlyArray<string>> => {
  const get = async <T>(path: string, none: (status: number, code: number | undefined) => boolean = () => false): Promise<T | undefined> => {
    const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${login.accountId}${path}`, { headers: { authorization: `Bearer ${login.token}` } })
    const body = await response.json().catch(() => ({})) as { result?: T; errors?: ReadonlyArray<{ code?: number }> }
    if (response.ok) return body.result
    if (response.status === 404 || none(response.status, body.errors?.[0]?.code)) return undefined
    throw Error(`Could not tell what the account already has, so nothing was changed: Cloudflare API ${path.split("?")[0]} failed with HTTP ${response.status}`)
  }
  // An account that never used Access refuses these two: it has none.
  const noAccess = (status: number) => status === 403
  const [worker, bucket, applications = [], tokens = [], run, push] = await Promise.all([
    get<object>(`/workers/scripts/${host}/settings`),
    // R2 is off (10042), or CI's token can't read it yet: this deploy makes no bucket either.
    get<object>(`/r2/buckets/${host}-cache`, (status, code) => code === 10042 || (process.env.CI === "true" && (status === 401 || status === 403))),
    get<ReadonlyArray<Named>>("/access/apps?per_page=1000", noAccess), get<ReadonlyArray<Named>>("/access/service_tokens?per_page=1000", noAccess),
    get<object>(`/workflows/${host}`), get<object>(`/workflows/${host}-push`),
  ])
  // `fqn`: its resource in infrastructure.ts. One that a setup was still making when it stopped has no id in the state yet: its
  // name does for what has one of a kind. Access allows any number of a name: those need their id. A token's secret is shown
  // once, so setup can't go on with one that it has no id of; teardown deletes it.
  const byId = ["Access", "BypassAccess", ...op === "setup" ? ["Agents"] : []]
  const held = (fqn: string, ids: ReadonlyArray<string>) => !byId.includes(fqn) && record.unfinished.includes(fqn) || ids.some(id => record.ids.includes(id))
  const gitPath = new RegExp(`^${host}\\.[^./]+\\.workers\\.dev/git$`)
  // The host's runs push to it, so what is there is the host's own once its Worker is in the state. A repository without images is as good as none.
  const images = record.names.includes("Host") ? undefined : registry(login.accountId, host)
  const pushed = images && (await tagsOf(images.repository, await registryCredential(images, login.token, ["pull"]))).length > 0
  return [...([
    ["Host", worker && [host], `Worker ${host}`],
    ["TaskCache", bucket && [`${host}-cache`], `R2 bucket ${host}-cache`],
    ["Agents", tokens.filter(token => token.name === `${host}-agents`).map(token => token.id), `Access service token ${host}-agents`],
    ["Access", applications.filter(application => application.name === host).map(application => application.id), `Access application ${host}`],
    ["BypassAccess", applications.filter(application => gitPath.test(application.domain ?? "")).map(application => application.id), `Access application for ${host}'s /git`],
    ["Run", run && [host], `Workflow ${host}`],
    ["Push", push && [`${host}-push`], `Workflow ${host}-push`],
  ] as const).flatMap(([fqn, ids, what]) => ids?.length && !held(fqn, ids) ? [what] : []), ...pushed ? [`Container images ${images.repository.slice(login.accountId.length + 1)}`] : []]
}

/** Throws when the state already holds a host that was only named after the project: two projects can give one name
 * (`foo` and `effect-ci-foo`, or two folders called `app`), and the project of this one points its Git remote at it. */
export const refuseAnothers = (host: string, record: HostRecord, op: "setup" | "teardown"): void => {
  // A first setup that stopped halfway didn't get to the remote: it goes on.
  if (!record.names.includes("Host") || (op === "setup" && record.unfinished.length)) return
  throw Error(`Host ${host} is already set up, and this project's Git remotes don't point at it: it may be another project's. Nothing was ${op === "setup" ? "changed" : "deleted"}.\n` +
    (op === "setup" ? `To use that host for this project too:\n  ci setup --name ${host}\nFor a host of its own, pick another name:\n  ci setup --name <host>`
      : `If it is the one you mean:\n  ci teardown --name ${host}`))
}

/** Throws when `found` has anything in it. */
export const refuseTaken = (login: Login, host: string, found: ReadonlyArray<string>): void => {
  if (!found.length) return
  throw Error(`Cloudflare account ${login.accountId} already has these, and the state of host ${host} (${stateIn()}) doesn't: setup would take them over. Nothing was changed.\n` +
    `${found.map(thing => `  ${thing}`).join("\n")}\nGive the host another name:\n  ci setup --name <host>\n` +
    `Or, if this host was set up on another computer, run setup there. If its state is lost, delete by hand what you know is the host's.`)
}

/** Throws when there is no state for the host. `found`: what the account has under its names. */
export const refuseStateless = (login: Login, host: string, record: HostRecord, found: ReadonlyArray<string>): void => {
  if (record.names.length || !found.length) return
  throw Error(`There is no state for host ${host} (${stateIn()}), so nothing shows whose these are in Cloudflare account ${login.accountId}. Nothing was deleted.\n` +
    `${found.map(thing => `  ${thing}`).join("\n")}\nIf the host was set up on another computer, run this there:\n  ci teardown${flags(host)}\n` +
    `If its state is lost, delete by hand what you know is the host's.`)
}

const stateIn = () => process.env.EFFECT_CI_STATE_STORE === "cloudflare" ? "in the account's State Store" : "on this computer"
