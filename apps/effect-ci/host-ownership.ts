// What setup may take over. A host's things have fixed names (`<host>-cache`), so another thing can already have one,
// and a matching name proves nothing. Ours is what the deployment record holds, or what the host's own Worker, which
// Alchemy tags with the stack and stage that made it, says it uses.
import type { HostRecord } from "./host-record.ts"

type Login = { readonly token: string; readonly accountId: string }
interface Binding { readonly name: string; readonly type: string; readonly text?: string; readonly bucket_name?: string }
interface Worker { readonly tags?: ReadonlyArray<string> | null; readonly bindings?: ReadonlyArray<Binding> }

const isHostWorker = (worker: Worker, host: string) =>
  ["alchemy:stack:EffectCI", `alchemy:stage:${host}`].every(tag => worker.tags?.includes(tag)) ||
  !!worker.bindings?.some(binding => binding.name === "EFFECT_CI_HOST_NAME" && binding.text === host)

/** What has one of the names of `host`, and can't be shown to be that host's. */
export const notOurs = async (login: Login, host: string, record: HostRecord): Promise<ReadonlyArray<string>> => {
  const get = async <T>(path: string, none: (status: number, code: number | undefined) => boolean = () => false): Promise<T | undefined> => {
    const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${login.accountId}${path}`, { headers: { authorization: `Bearer ${login.token}` } })
    const body = await response.json().catch(() => ({})) as { result?: T; errors?: ReadonlyArray<{ code?: number }> }
    if (response.ok) return body.result
    if (response.status === 404 || none(response.status, body.errors?.[0]?.code)) return undefined
    throw Error(`Could not tell what the account already has, so nothing was changed: Cloudflare API ${path.split("?")[0]} failed with HTTP ${response.status}`)
  }
  const bucketName = `${host}-cache`
  const [worker, bucket] = await Promise.all([
    get<Worker>(`/workers/scripts/${host}/settings`),
    // R2 is off (10042), or CI's token can't read it yet: this deploy makes no bucket either.
    get<object>(`/r2/buckets/${bucketName}`, (status, code) => code === 10042 || (process.env.CI === "true" && (status === 401 || status === 403))),
  ])
  const ours = worker && isHostWorker(worker, host) ? worker : undefined
  const bucketIsOurs = record.ids.includes(bucketName) || record.unfinished.includes("TaskCache") || ours?.bindings?.some(binding => binding.type === "r2_bucket" && binding.bucket_name === bucketName)
  return bucket && !bucketIsOurs ? [`R2 bucket ${bucketName}`] : []
}

/** Throws when setup would take over, and change, something that may be someone's own. `--adopt` doesn't allow it either. */
export const refuseNotOurs = (login: Login, host: string, found: ReadonlyArray<string>): void => {
  if (!found.length) return
  throw Error(`Cloudflare account ${login.accountId} already has what host ${host} would use, and nothing shows that it belongs to an Effect CI host. Nothing was changed.\n` +
    `${found.map(thing => `  ${thing}`).join("\n")}\nGive the host another name:\n  ci setup --name <worker>\n` +
    `If you know they are left over from an earlier host, delete them in the Cloudflare dashboard, then run setup again.`)
}
