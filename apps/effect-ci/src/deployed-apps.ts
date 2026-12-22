// Live sites a host's runs deployed. The host marks a Worker it made itself, on the Worker, through the deploy proxy:
// `ci teardown` finds them by that mark and offers to delete only those. A name proves nothing. Neither does a mark alone:
// the mark names the deployment the host made last, so one made by hand after it shows.

/** On every Worker this host made. */
export const hostTag = (host: string) => `effect-ci-host-${host}`
/** The deployment the host made last. */
export const deploymentTag = (id: string) => `effect-ci-deployment-${id}`
const deploymentPrefix = deploymentTag("")
const marks = (tag: string) => tag.startsWith("effect-ci-host-") || tag.startsWith(deploymentPrefix)
export const deploymentOf = (tags: ReadonlyArray<string>) => tags.find(tag => tag.startsWith(deploymentPrefix))?.slice(deploymentPrefix.length)

/** The Worker a request writes, by name; undefined for a read or anything else. */
export const workerWritten = (account: string, method: string, url: URL, body?: string): string | undefined => {
  if (method === "GET" || method === "HEAD") return undefined
  const base = `/client/v4/accounts/${account}/workers/`
  if (!url.pathname.startsWith(base)) return undefined
  const rest = url.pathname.slice(base.length), script = /^scripts\/([^/]+)/.exec(rest)?.[1]
  if (script) return decodeURIComponent(script)
  // The newer API makes the Worker first, by name; its versions and deployments follow under /scripts/<name>.
  if (rest === "workers" && method === "POST" && body) {
    try { const { name } = JSON.parse(body) as { name?: unknown }; return typeof name === "string" ? name : undefined } catch { return undefined }
  }
  return undefined
}

type Call = (path: string, init?: RequestInit) => Promise<Response>
type Whose = "new" | "ours" | "theirs"

/** For one command's deploys. A Worker it marks is one that didn't exist before this command's first write to it,
 * or one this host marked before. Anything else (someone's Worker of the same name) is left as it is. */
export class AppMarker {
  private readonly before = new Map<string, Promise<Whose>>()
  private readonly host: string
  private readonly call: Call
  constructor(host: string, call: Call) { this.host = host; this.call = call }

  /** Before the first write to `name`: whether this host may mark it. */
  seen(name: string): Promise<Whose> {
    if (!this.before.has(name)) this.before.set(name, this.look(name).catch(() => "theirs" as const))
    return this.before.get(name)!
  }

  private async look(name: string): Promise<Whose> {
    const response = await this.call(`/workers/scripts/${encodeURIComponent(name)}/script-settings`)
    if (response.status === 404) return "new"
    if (!response.ok) return "theirs"
    return (await tagsIn(response)).includes(hostTag(this.host)) ? "ours" : "theirs"
  }

  /** After a write to `name` that succeeded: the host's mark, with its newest deployment. Never throws. */
  async mark(name: string): Promise<void> {
    try {
      if (await this.seen(name) === "theirs") return
      const at = `/workers/scripts/${encodeURIComponent(name)}`
      const settings = await this.call(`${at}/script-settings`)
      if (!settings.ok) return
      const tags = await tagsIn(settings), deployments = await this.call(`${at}/deployments`)
      const latest = deployments.ok ? newest(((await deployments.json()) as { result?: { deployments?: ReadonlyArray<{ id?: string; created_on?: string }> } }).result?.deployments ?? []) : undefined
      const next = [...tags.filter(tag => !marks(tag)), hostTag(this.host), ...latest ? [deploymentTag(latest)] : []]
      if (next.join(" ") === tags.join(" ")) return
      await this.call(`${at}/script-settings`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ tags: next }) })
    } catch { /* A mark that can't be written leaves the site unproven; the deploy goes on. */ }
  }
}

const tagsIn = async (response: Response): Promise<ReadonlyArray<string>> =>
  ((await response.json()) as { result?: { tags?: ReadonlyArray<string> | null } }).result?.tags ?? []

export const newest = (deployments: ReadonlyArray<{ id?: string; created_on?: string }>): string | undefined =>
  [...deployments].sort((a, b) => (b.created_on ?? "").localeCompare(a.created_on ?? ""))[0]?.id
