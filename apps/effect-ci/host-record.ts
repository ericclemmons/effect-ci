// Which account a host's deployment record is about. The record is on this computer (or in one account's
// State Store), under the host's name alone: nothing else ties it to the account someone is signed in to.
import { State, type StateService } from "alchemy/State/State"
import * as Effect from "effect/Effect"
import type { StackPlan } from "alchemy/Alchemist"

type Login = { readonly token: string; readonly accountId: string }
export interface HostRecord {
  readonly names: ReadonlyArray<string>
  readonly accounts: ReadonlyArray<string>
  /** What Cloudflare gave the recorded things when it made them, and nothing else has. A name isn't one. */
  readonly ids: ReadonlyArray<string>
  /** The audiences of the host's Access application: its Worker holds the one it was deployed with. */
  readonly audiences: ReadonlyArray<string>
  /** The host's Container applications. An image that has none of its own is recorded with an empty id: `applicationIds` leaves it out. Those built from a Dockerfile keep their images in a repository of the same name. */
  readonly containers: ReadonlyArray<{ readonly id: string; readonly name: string }>
  /** The lifecycle rules the state has for the task cache's bucket that name whose it is. None: made before they did. */
  readonly bucketRules: ReadonlyArray<string>
  /** Recorded as being made, by a setup that stopped before it could say what it made. */
  readonly unfinished: ReadonlyArray<string>
  /** A teardown has started, and not everything it found is gone. */
  readonly tearingDown?: Teardown | undefined
  /** The project its first setup ran for (HostProject.ids). */
  readonly startedBy?: string | undefined
}
/** What only the deleted things could tell: kept in the state until the last of it is gone. */
export interface Teardown extends Pick<HostRecord, "ids" | "audiences" | "containers"> {
  /** When the task cache's bucket was made. */
  readonly bucket?: string | undefined
}

const idKeys = ["workerId", "serviceTokenId", "applicationId", "workflowId", "tokenId"]
const idsOf = (row: object | undefined): ReadonlyArray<string> => {
  if (!row) return []
  const { attr, old } = row as { readonly attr?: Record<string, unknown>; readonly old?: object }
  return [...idKeys.map(key => attr?.[key]).filter((id): id is string => typeof id === "string" && id !== ""), ...idsOf(old)]
}

/** Every deploy already records the account: Alchemy keeps `accountId` with each resource it makes there. */
const accountOf = (row: object | undefined): ReadonlyArray<string> => {
  if (!row) return []
  // `old`: what an update or replacement that didn't finish started from.
  const { attr, props, input, old } = row as Record<"attr" | "props" | "input", { readonly accountId?: unknown } | undefined> & { readonly old?: object }
  return [...[attr?.accountId ?? props?.accountId ?? input?.accountId].filter((id): id is string => typeof id === "string" && id !== ""), ...accountOf(old)]
}

const audiencesOf = (row: object | undefined): ReadonlyArray<string> => {
  if (!row) return []
  const { attr, props, old } = row as { readonly attr?: { readonly aud?: unknown }; readonly props?: { readonly env?: { readonly EFFECT_CI_ACCESS_AUD?: unknown } }; readonly old?: object }
  return [...[attr?.aud, props?.env?.EFFECT_CI_ACCESS_AUD].filter((aud): aud is string => typeof aud === "string" && aud !== ""), ...audiencesOf(old)]
}

/** What Cloudflare knows these by, each once. Never empty: a request about "" would be about all of them. */
export const applicationIds = (containers: HostRecord["containers"]): ReadonlyArray<string> => [...new Set(containers.map(({ id }) => id).filter(id => id !== ""))]

/** The id of the task cache's one lifecycle rule names the host's Access application: whose bucket it is, after the Worker is gone too. */
export const bucketRule = (applicationId: string) => `${rulePrefix}${applicationId}`
const rulePrefix = "expire-1-day-"
const bucketRulesOf = (row: object | undefined): ReadonlyArray<string> => {
  if (!row) return []
  const { attr, old } = row as { readonly attr?: { readonly lifecycleRules?: ReadonlyArray<{ readonly id?: string }> }; readonly old?: object }
  return [...(attr?.lifecycleRules ?? []).flatMap(({ id }) => id?.startsWith(rulePrefix) ? [id] : []), ...bucketRulesOf(old)]
}

const containersOf = (row: object | undefined): HostRecord["containers"] => {
  if (!row) return []
  const { attr, old } = row as { readonly attr?: Record<string, unknown>; readonly old?: object }
  return [...typeof attr?.applicationName === "string" && typeof attr.applicationId === "string" ? [{ id: attr.applicationId, name: attr.applicationName }] : [], ...containersOf(old)]
}

/** Each once. The images of one Durable Object share an application, and have a repository each. */
export const merged = (containers: HostRecord["containers"]) => [...new Map(containers.map(container => [`${container.id} ${container.name}`, container])).values()]
// Beside the host's own records, which a destroy deletes one by one.
const teardownAt = { stage: "teardown", fqn: "Teardown" } as const, startedByAt = { stage: "setup", fqn: "Project" } as const
type At = typeof teardownAt | typeof startedByAt
const beside = (plan: Pick<StackPlan, "stack">, { stage, fqn }: At) => ({ stack: plan.stack.name, stage: `${plan.stack.stage}.${stage}`, fqn })

const keep = (plan: Pick<StackPlan, "stack" | "context">, where: At, output: unknown) => Effect.gen(function* () {
  const state: StateService = yield* Effect.flatten(State), at = beside(plan, where)
  if (output === undefined) return yield* state.delete(at)
  yield* state.set({ ...at, value: { kind: "action", actionType: at.fqn, namespace: undefined, fqn: at.fqn, logicalId: at.fqn, status: "ran", downstream: [], inputHash: "", input: {}, output } })
}).pipe(Effect.provide(plan.context))

/** Keeps what a teardown needs to go on after it stops, or forgets it. */
export const keepTeardown = (plan: Pick<StackPlan, "stack" | "context">, teardown: Teardown | undefined) => keep(plan, teardownAt, teardown)

/** Keeps which project a new host's setup runs for, or forgets it. */
export const keepStartedBy = (plan: Pick<StackPlan, "stack" | "context">, project: string | undefined) => keep(plan, startedByAt, project)

/** A host set up before `TaskCache` had `forceDestroy` has a record that doesn't let Alchemy empty the bucket, and R2 deletes no full one.
 * Only for a teardown that has shown the bucket is the host's, and only when the bucket still has the rule the record has: such a record's rule
 * may name no host, and then the Worker's binding, a name, was all that showed it. True when the record changed: plan again. */
export const mayEmptyBucket = (plan: Pick<StackPlan, "stack" | "context">, bucket: string, rulesNow: () => Promise<ReadonlyArray<string>>) => Effect.gen(function* () {
  const state: StateService = yield* Effect.flatten(State), at = { stack: plan.stack.name, stage: plan.stack.stage, fqn: "TaskCache" }
  const row = yield* state.get(at)
  if (!row || !("props" in row) || row.props?.forceDestroy === true) return false
  const { bucketName, lifecycleRules = [] } = (row.attr ?? {}) as { readonly bucketName?: string; readonly lifecycleRules?: ReadonlyArray<{ readonly id?: string }> }
  // R2 gives every new bucket a rule of its own: only setup's counts.
  const recorded = lifecycleRules.flatMap(({ id }) => id !== undefined && `${id}-`.startsWith(rulePrefix) ? [id] : [])
  if (bucketName !== bucket || !recorded.length) return false
  const now = yield* Effect.promise(rulesNow)
  if (!recorded.some(id => now.includes(id))) return false
  yield* state.set({ ...at, value: { ...row, props: { ...row.props, forceDestroy: true } } })
  return true
}).pipe(Effect.provide(plan.context))

/** What `plan`'s store has recorded for its host. */
export const hostRecord = (plan: Pick<StackPlan, "stack" | "context">) => Effect.gen(function* () {
  const state: StateService = yield* Effect.flatten(State), at = { stack: plan.stack.name, stage: plan.stack.stage }
  const names = yield* state.list(at)
  const rows = yield* Effect.forEach(names, fqn => state.get({ ...at, fqn }))
  const kept = (where: At) => state.get(beside(plan, where)).pipe(Effect.map(row => row && "output" in row ? row.output as unknown : undefined))
  const tearingDown = (yield* kept(teardownAt)) as Teardown | undefined, startedBy = (yield* kept(startedByAt)) as string | undefined
  return { names, bucketRules: rows.flatMap(bucketRulesOf), accounts: [...new Set(rows.flatMap(accountOf))], tearingDown, startedBy, ids: [...rows.flatMap(idsOf), ...tearingDown?.ids ?? []],
    audiences: [...rows.flatMap(audiencesOf), ...tearingDown?.audiences ?? []], containers: merged([...rows.flatMap(containersOf), ...tearingDown?.containers ?? []]),
    unfinished: rows.flatMap(row => row && "status" in row && row.status === "creating" && !row.attr ? [row.fqn] : []) } satisfies HostRecord
}).pipe(Effect.provide(plan.context))

const api = (login: Login, path: string) => fetch(`https://api.cloudflare.com/client/v4/accounts/${path}`, { headers: { authorization: `Bearer ${login.token}` } })

/** `Name (id)`, or the id alone where this login can't read the name. */
const accountName = async (login: Login, id: string) => {
  const found = await api(login, id).then(async response => response.ok ? (await response.json() as { result?: { name?: string } }).result?.name : undefined).catch(() => undefined)
  return found ? `${found} (${id})` : id
}

const flags = (host: string) => ` --name ${host}`

/** Throws when the host was set up in another account than the one signed in to. */
export const refuseOtherAccount = async (login: Login, host: string, record: HostRecord, command: "setup" | "teardown"): Promise<void> => {
  const others = record.accounts.filter(id => id !== login.accountId)
  if (!others.length) return
  const [there, here] = [await Promise.all(others.map(id => accountName(login, id))), await accountName(login, login.accountId)]
  throw Error(`Host ${host} was set up in Cloudflare account ${there.join(" and ")}, and you are signed in to ${here}. Nothing was ${command === "setup" ? "changed" : "deleted"}.\n` +
    `Sign in to the account that has it (cf auth login), then run it there:\n  CLOUDFLARE_ACCOUNT_ID=${others[0]} ci ${command}${flags(host)}` +
    (command === "setup" ? `\nFor a host in this account too, give it another name: ci setup --name <host>` : ""))
}

/** Throws when the record can't say where the host is. */
export const refuseNoAccount = (host: string, record: HostRecord): void => {
  if (record.names.length && !record.accounts.length) throw Error(`The record of host ${host} doesn't say which Cloudflare account it is in. Nothing was deleted.\n` +
    `Sign in to the account that has it, set it up again, then tear it down:\n  ci setup${flags(host)}\n  ci teardown${flags(host)}`)
}

/** Reading a State Store the account doesn't have would create one there. */
export const refuseMissingStore = async (login: Login, host: string): Promise<void> => {
  if (process.env.EFFECT_CI_STATE_STORE !== "cloudflare") return
  const response = await api(login, `${login.accountId}/workers/scripts/alchemy-state-store/settings`)
  if (response.ok) return
  if (response.status !== 404) throw Error(`Could not look for the State Store, so nothing was deleted: Cloudflare API failed with HTTP ${response.status}`)
  throw Error(`Cloudflare account ${await accountName(login, login.accountId)} has no State Store, so it has no record of host ${host}. Nothing was deleted.\n` +
    `Sign in to the account that has the host (cf auth login), or leave out EFFECT_CI_STATE_STORE=cloudflare if a computer has its record.`)
}
