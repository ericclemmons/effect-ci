// Which account a host's deployment record is about. The record is on this computer (or in one account's
// State Store), under the host's name alone: nothing else ties it to the account someone is signed in to.
import { State, type StateService } from "alchemy/State/State"
import * as Effect from "effect/Effect"
import type { StackPlan } from "alchemy/Alchemist"

type Login = { readonly token: string; readonly accountId: string }
export interface HostRecord {
  readonly names: ReadonlyArray<string>
  readonly accounts: ReadonlyArray<string>
  /** What Cloudflare knows the recorded things by. */
  readonly ids: ReadonlyArray<string>
  /** Recorded as being made, by a setup that stopped before it could say what it made. */
  readonly unfinished: ReadonlyArray<string>
}

const idKeys = ["bucketName", "serviceTokenId", "applicationId", "tokenId"]
const idsOf = (row: object | undefined): ReadonlyArray<string> => {
  if (!row) return []
  const { attr, old } = row as { readonly attr?: Record<string, unknown>; readonly old?: object }
  return [...idKeys.map(key => attr?.[key]).filter((id): id is string => typeof id === "string"), ...idsOf(old)]
}

/** Every deploy already records the account: Alchemy keeps `accountId` with each resource it makes there. */
const accountOf = (row: object | undefined): ReadonlyArray<string> => {
  if (!row) return []
  // `old`: what an update or replacement that didn't finish started from.
  const { attr, props, input, old } = row as Record<"attr" | "props" | "input", { readonly accountId?: unknown } | undefined> & { readonly old?: object }
  return [...[attr?.accountId ?? props?.accountId ?? input?.accountId].filter((id): id is string => typeof id === "string" && id !== ""), ...accountOf(old)]
}

/** What `plan`'s store has recorded for its host. */
export const hostRecord = (plan: Pick<StackPlan, "stack" | "context">) => Effect.gen(function* () {
  const state: StateService = yield* Effect.flatten(State), at = { stack: plan.stack.name, stage: plan.stack.stage }
  const names = yield* state.list(at)
  const rows = yield* Effect.forEach(names, fqn => state.get({ ...at, fqn }))
  return { names, accounts: [...new Set(rows.flatMap(accountOf))], ids: rows.flatMap(idsOf),
    unfinished: rows.flatMap(row => row && "status" in row && row.status === "creating" && !row.attr ? [row.fqn] : []) } satisfies HostRecord
}).pipe(Effect.provide(plan.context))

const api = (login: Login, path: string) => fetch(`https://api.cloudflare.com/client/v4/accounts/${path}`, { headers: { authorization: `Bearer ${login.token}` } })

/** `Name (id)`, or the id alone where this login can't read the name. */
const accountName = async (login: Login, id: string) => {
  const found = await api(login, id).then(async response => response.ok ? (await response.json() as { result?: { name?: string } }).result?.name : undefined).catch(() => undefined)
  return found ? `${found} (${id})` : id
}

const flags = (host: string) => host === "effect-ci" ? "" : ` --name ${host}`

/** Throws when the host was set up in another account than the one signed in to. */
export const refuseOtherAccount = async (login: Login, host: string, record: HostRecord, command: "setup" | "teardown"): Promise<void> => {
  const others = record.accounts.filter(id => id !== login.accountId)
  if (!others.length) return
  const [there, here] = [await Promise.all(others.map(id => accountName(login, id))), await accountName(login, login.accountId)]
  throw Error(`Host ${host} was set up in Cloudflare account ${there.join(" and ")}, and you are signed in to ${here}. Nothing was ${command === "setup" ? "changed" : "deleted"}.\n` +
    `Sign in to the account that has it (cf auth login), then run it there:\n  CLOUDFLARE_ACCOUNT_ID=${others[0]} ci ${command}${flags(host)}` +
    (command === "setup" ? `\nFor a host in this account too, give it another name: ci setup --name <worker>` : ""))
}

/** Throws unless the record can delete the host: teardown finds the host's images and snapshots by name, and would
 * delete those of a host it can't delete. `worker`: the signed-in account has a Worker of that name. */
export const refuseUnrecorded = (login: Login, host: string, record: HostRecord, worker: boolean): void => {
  if (record.names.length && !record.accounts.length) throw Error(`The record of host ${host} doesn't say which Cloudflare account it is in. Nothing was deleted.\n` +
    `Sign in to the account that has it, set it up again, then tear it down:\n  ci setup${flags(host)}\n  ci teardown${flags(host)}`)
  if (!worker || record.names.includes("Host")) return
  const where = process.env.EFFECT_CI_STATE_STORE === "cloudflare" ? "the account's State Store" : "this computer"
  throw Error(`Worker ${host} is in Cloudflare account ${login.accountId}, but ${where} has no record of setting it up. Nothing was deleted.\n` +
    `Run teardown on the computer that set it up. If that one is gone, take the host over first, then tear it down:\n  ci setup${flags(host)} --adopt\n  ci teardown${flags(host)}`)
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
