// Which project a command is run for, and whether the host it is about to change is that project's. A Git remote says where a
// project pushes, not whose the host is: without --name, setup and teardown go on only with more than that.
import type { HostRecord } from "./host-record.ts"

type Login = { readonly token: string; readonly accountId: string }
type Op = "setup" | "teardown"
export interface HostProject {
  /** `--name` was given: that host, whoever's it is. */
  readonly asked: boolean
  /** The host the project's Git remotes point at. */
  readonly origin?: string | undefined
  /** What a host of the project's own is called. */
  readonly own?: string | undefined
  /** What tells the project from another of its name, the best first: its `origin`, then its folder. */
  readonly ids?: ReadonlyArray<string> | undefined
  /** What the project is called on its host. */
  readonly repository?: string | undefined
}

const nothing = (op: Op) => `Nothing was ${op === "setup" ? "changed" : "deleted"}.`
const get = (login: Login, path: string) => fetch(`https://api.cloudflare.com/client/v4/accounts/${login.accountId}${path}`, { headers: { authorization: `Bearer ${login.token}` } })

/** Where the account serves a host of this name; undefined when it has no workers.dev address yet. */
export const hostOrigin = async (login: Login, host: string): Promise<string | undefined> => {
  const response = await get(login, "/workers/subdomain")
  if (!response.ok && response.status !== 404) throw Error(`Could not read the account's workers.dev address, so nothing was changed: Cloudflare API failed with HTTP ${response.status}`)
  const { result } = await response.json().catch(() => ({})) as { result?: { subdomain?: string } }
  return result?.subdomain ? `https://${host}.${result.subdomain}.workers.dev` : undefined
}

/** Throws when the host the project is on is another account's: this one can have one of the same name. */
export const refuseElsewhere = (login: Login, project: HostProject, here: string | undefined, op: Op): void => {
  if (project.asked || !project.origin || project.origin === here) return
  throw Error(`This project is on ${project.origin}, which isn't in Cloudflare account ${login.accountId}, where you are signed in. ${nothing(op)}\n` +
    `Sign in to the account that has it (cf auth login), then run this again.` + (op === "setup" ? `\nFor a host in this account, name it:\n  ci setup --name <host>` : ""))
}

const startedIt = (record: HostRecord, project: HostProject) => record.startedBy !== undefined && !!project.ids?.includes(record.startedBy)

/** Throws when the state already holds a host that was only named after the project: two projects can give one name
 * (`foo` and `effect-ci-foo`, or two folders called `app`). The project that set it up, or began to, goes on. */
export const refuseAnothers = (host: string, record: HostRecord, project: HostProject, op: Op): void => {
  if (project.asked || project.origin || startedIt(record, project) || (!record.names.length && !record.tearingDown)) return
  const by = record.startedBy ? ` by ${record.startedBy}` : ""
  throw Error(`Host ${host} ${record.names.includes("Host") && !record.unfinished.length ? `is already set up${by}` : `was partly set up${by}, by a setup that stopped`}, and this project's Git remotes don't point at it: it may be another project's. ${nothing(op)}\n` +
    (op === "setup" ? `To use that host for this project too:\n  ci setup --name ${host}\nFor a host of its own, pick another name:\n  ci setup --name <host>`
      : `If it is the one you mean:\n  ci teardown --name ${host}`))
}

/** The projects that have pushed to the host; undefined when this login can't list them. */
export const hostProjects = async (login: Login, namespace: string): Promise<ReadonlyArray<string> | undefined> => {
  const names: string[] = []
  for (let cursor = ""; ;) {
    const response = await get(login, `/artifacts/namespaces/${namespace}/repos?limit=100${cursor && `&cursor=${encodeURIComponent(cursor)}`}`)
    if (response.status === 404) return names
    if (response.status === 401 || response.status === 403) return undefined
    if (!response.ok) throw Error(`Could not tell which projects are on the host, so nothing was deleted: Cloudflare API failed with HTTP ${response.status}`)
    const { result = [], result_info } = await response.json() as { result?: ReadonlyArray<{ name: string }>; result_info?: { cursor?: string | null } }
    names.push(...result.map(({ name }) => name))
    if (!result.length || !result_info?.cursor || result_info.cursor === cursor) return names.sort()
    cursor = result_info.cursor
  }
}

/** What setup says before it changes a host other projects use; undefined for the project's own, and a new one. */
export const sharedNotice = (host: string, record: HostRecord, project: HostProject, projects: ReadonlyArray<string> = []): string | undefined => {
  const anothers = record.startedBy !== undefined && !startedIt(record, project)
  if (!record.names.length || !(anothers || projects.some(name => name !== project.repository))) return undefined
  return `Host ${host} is shared${anothers ? `, and was set up by ${record.startedBy}` : ""}: what setup changes, it changes for every project on it${projects.length ? ` (${projects.join(", ")})` : ""}.`
}

/** Throws, for a teardown without --name, unless the host is the project's alone. Call it once everything by the host's names
 * is shown to be the host's (refuseTaken): the command it prints passes that too. */
export const refuseShared = (host: string, record: HostRecord, project: HostProject, projects: ReadonlyArray<string> | undefined): void => {
  if (project.asked || (!record.names.length && !record.tearingDown)) return
  const others = projects?.filter(name => name !== project.repository)
  const why = host !== project.own ? `This project is on host ${host}, which isn't named after it`
    : record.startedBy === undefined ? `Nothing says which project set host ${host} up`
    : !startedIt(record, project) ? `Host ${host} was set up by ${record.startedBy}, not by this project`
    : !others ? `Which projects are on host ${host} couldn't be read`
    : others.length ? `Host ${host} has other projects on it` : undefined
  if (why) throw Error(`${why}. ${nothing("teardown")}\n${projects?.length ? `On it, and without a host once it is gone:\n${projects.map(name => `  ${name}`).join("\n")}\n` : ""}` +
    `To remove it all the same, name it:\n  ci teardown --name ${host}`)
}
