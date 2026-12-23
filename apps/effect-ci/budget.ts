// `ci setup --budget`. The budget is one Worker secret that only this file writes. Cloudflare keeps a
// secret an upload leaves out, so no deploy resets it, and writing it changes nothing else.
// A new host's first deploy brings its budget as a setting (EFFECT_CI_FIRST_BUDGET), which counts until
// there is a secret: a setup that is interrupted leaves no host without one.
import { existsSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { parseEnv } from "node:util"
import { hostOrigin, refuseElsewhere, type HostProject } from "./host-project.ts"
import { cloudflareLogin } from "./cloudflare-login.ts"
import { billingMonth } from "./src/billing-month.ts"
import { budgetCommand } from "./src/budget-change.ts"

/** A new host's budget, in dollars a month. */
export const defaultBudget = 10

/** The Worker secret `EFFECT_CI_BUDGET`. Only `ci setup --budget` writes it; a deploy never touches it. */
export interface Budget {
  /** A month, or no limit. */
  readonly dollars: number | "off"
  /** The day of the month the account's billing month starts. Not known: the host counts calendar months. */
  readonly day?: number
}

/** `GET /budget`. */
export interface BudgetStatus {
  /** Undefined: none was ever set, which limits nothing, like "off". */
  readonly budget?: number | "off"
  readonly used: number
  readonly since: number
  readonly resets: number
  /** It counts calendar months: nobody told it the account's billing day. */
  readonly calendar?: true
}

export interface HostBudget extends Partial<BudgetStatus> {
  readonly host: string
  /** What it was, when this command changed it. */
  readonly was?: number | "off" | "none"
  readonly changed: boolean
  /** The command that changes it. */
  readonly change: string
}

/** What the host itself says to a GET, with the agent token setup wrote. Undefined: this computer has none, or it didn't answer. */
export const askHost = async <T>(host: string, path: string): Promise<T | "older" | undefined> => {
  const file = join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "effect-ci", `${host}.env`)
  if (!existsSync(file)) return undefined
  const { EFFECT_CI_REMOTE_URL: url, CF_ACCESS_CLIENT_ID: id, CF_ACCESS_CLIENT_SECRET: secret } = parseEnv(readFileSync(file, "utf8"))
  if (!url || !id || !secret) return undefined
  const response = await fetch(new URL(path, url), { redirect: "manual", signal: AbortSignal.timeout(10_000),
    headers: { "CF-Access-Client-Id": id, "CF-Access-Client-Secret": secret } }).catch(() => undefined)
  if (response?.status === 404) return "older"
  return response?.ok ? await response.json() as T : undefined
}

/** The day the account's billing month starts, by its Workers plan. The `cf` login can read it; an API token may not. */
const billingDay = async ({ token, accountId }: { readonly token: string; readonly accountId: string }): Promise<{ readonly day?: number }> => {
  const plans = await fetch(`https://api.cloudflare.com/client/v4/accounts/${accountId}/subscriptions`, { headers: { authorization: `Bearer ${token}` } })
    .then(response => response.json()).catch(() => undefined) as { result?: ReadonlyArray<{ rate_plan?: { id?: string }; current_period_start?: string }> } | undefined
  const start = plans?.result?.find(plan => plan.rate_plan?.id === "workers_paid")?.current_period_start
  return start ? { day: new Date(start).getUTCDate() } : {}
}

/** What a new host's first deploy brings (EFFECT_CI_FIRST_BUDGET). */
export const firstBudget = async (login: { readonly token: string; readonly accountId: string }, dollars: number | "off" = defaultBudget): Promise<string> =>
  JSON.stringify({ dollars, ...await billingDay(login) } satisfies Budget)

const restarts = (host: string) => `Setting the budget restarts ${host}: checks running now carry on, or start over.`

/** Reads the host's budget and what is used of it and, given `budget`, sets that first. */
export const hostBudget = async (host: string, budget?: number | "off", options: { readonly plan?: boolean; readonly project?: HostProject | undefined } = {}): Promise<HostBudget> => {
  if (options.project?.origin && !options.project.asked) {
    const login = await cloudflareLogin()
    refuseElsewhere(login, options.project, await hostOrigin(login, host), "setup")
  }
  const now = await askHost<BudgetStatus>(host, "/budget")
  if (now === "older") {
    if (budget === undefined) return { host, changed: false, change: budgetCommand(host, undefined) }
    throw Error(`Host ${host} is older than budgets. Nothing was changed. Update it, then set the budget:\n  ci setup --name ${host}`)
  }
  if (budget === undefined || (now && now.budget === budget)) return { host, ...now, changed: false, change: budgetCommand(host, now?.budget) }
  const { token, accountId } = await cloudflareLogin()
  const api = (path: string, init: RequestInit = {}) => fetch(`https://api.cloudflare.com/client/v4/accounts/${accountId}${path}`,
    { ...init, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" } })
  const settings = await api(`/workers/scripts/${host}/settings`)
  const { result } = await settings.json().catch(() => ({})) as { result?: { bindings?: ReadonlyArray<{ name: string; text?: string }> } }
  // Never write to a Worker that isn't this host.
  if (!settings.ok || !result?.bindings?.some(binding => binding.name === "EFFECT_CI_HOST_NAME" && binding.text === host))
    throw Error(settings.ok || settings.status === 404 ? `There is no Effect CI host ${host}. Set it up first: ci setup` : `Could not read host ${host}, so its budget wasn't changed: Cloudflare API failed with HTTP ${settings.status}`)
  const was = now ? now.budget ?? "none" : undefined
  const value: Budget = { dollars: budget, ...await billingDay({ token, accountId }) }
  if (!options.plan) {
    // A secret is a new version of the Worker, which restarts its Durable Objects.
    console.error(restarts(host))
    const written = await api(`/workers/scripts/${host}/secrets`, { method: "PUT", body: JSON.stringify({ name: "EFFECT_CI_BUDGET", type: "secret_text", text: JSON.stringify(value) }) })
    if (!written.ok) throw Error(`The budget wasn't changed: Cloudflare API failed with HTTP ${written.status}`)
  }
  const { calendar: _, ...before } = now ?? {}
  return { host, ...before, resets: billingMonth(Date.now(), value.day ?? 1).end, ...(value.day ? {} : { calendar: true }), budget, ...(was === undefined ? {} : { was }),
    changed: true, change: budgetCommand(host, budget) }
}
