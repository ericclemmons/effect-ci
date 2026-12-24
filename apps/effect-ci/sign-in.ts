// Who may sign in to the host: the Cloudflare account's members, people named by email, or both. What a
// deploy writes, what it says about it, and the login methods those people need.
import { liveHost } from "./live-settings.ts"

type Env = Record<string, string | undefined>
type Login = { readonly token: string; readonly accountId: string }
/** Cloudflare's API answers in snake case, Alchemy's client in camel case, and its props name the account alone. */
type Member = string | { readonly account_id?: string; readonly accountId?: string }
interface Rule { readonly email?: { readonly email?: string }; readonly service_token?: { readonly token_id?: string }
  readonly cloudflare_account_member?: Member; readonly cloudflareAccountMember?: Member }
interface PolicyDemands { readonly approval_required?: boolean | null; readonly approvalRequired?: boolean | null; readonly isolation_required?: boolean | null; readonly isolationRequired?: boolean | null
  readonly purpose_justification_required?: boolean | null; readonly purposeJustificationRequired?: boolean | null }
interface Policy extends PolicyDemands { readonly mfa_config?: object | null; readonly mfaConfig?: object | null; readonly sessionDuration?: string | null; readonly name?: string; readonly decision?: string; readonly include?: ReadonlyArray<Rule>; readonly exclude?: ReadonlyArray<unknown>; readonly require?: ReadonlyArray<unknown> }
export interface Application { readonly id?: string; readonly name?: string; readonly aud?: string; readonly policies?: ReadonlyArray<Policy> }

/** Everyone a host lets in. `members`: whoever is in its Cloudflare account, as Cloudflare has it at each sign-in. */
export interface People { readonly emails: ReadonlyArray<string>; readonly members: boolean }
/** `mfa`: naming who may sign in doesn't make it writable either. */
export type SignIn = People | { readonly unkept: string; readonly members: boolean; readonly mfa?: true }

/** A deploy writes one policy of people and one for the host's own service token. Access that says
 * anything else would be wider, or gone, after it. */
export const signIn = (application: Application | undefined, accountId: string): SignIn => {
  if (!application) return { unkept: "its Access application wasn't found", members: false }
  const people = (application.policies ?? []).filter(policy => policy.decision === "allow"), others = (application.policies ?? []).filter(policy => policy.decision !== "allow")
  const emails = people.flatMap(policy => (policy.include ?? []).flatMap(rule => rule.email?.email ? [rule.email.email] : []))
  // Another account's members are a rule of somebody's own.
  const ownMembers = (rule: Rule) => {
    const member = rule.cloudflare_account_member ?? rule.cloudflareAccountMember
    return member !== undefined && [undefined, accountId].includes(typeof member === "string" ? member : member.account_id ?? member.accountId)
  }
  const members = people.some(policy => policy.include?.some(ownMembers))
  const unkept = (why: string) => ({ unkept: why, members })
  // Alchemy can't write a policy's own MFA rules. It keeps the application's.
  const mfa = (application.policies ?? []).find(policy => Object.values(policy.mfa_config ?? policy.mfaConfig ?? {}).some(value => value !== undefined && value !== null))
  if (mfa) return { ...unkept(`its Access policy "${mfa.name}" has its own MFA settings`), mfa: true }
  const demands = (policy: Policy) => [
    ...(policy.approval_required || policy.approvalRequired ? ["requires approval"] : []), ...(policy.isolation_required || policy.isolationRequired ? ["requires an isolated browser"] : []),
    ...(policy.purpose_justification_required || policy.purposeJustificationRequired ? ["asks for a reason"] : [])]
  const demanding = (application.policies ?? []).find(policy => demands(policy).length)
  if (demanding) return unkept(`its Access policy "${demanding.name}" ${demands(demanding).join(" and ")}`)
  const strange = [...people.filter(policy => policy.include?.some(rule => !rule.email?.email && !ownMembers(rule))), ...others.filter(policy => policy.decision !== "non_identity" || policy.include?.length !== 1 || !["service_token", "serviceToken"].some(rule => rule in policy.include![0]!)),
    ...(application.policies ?? []).filter(policy => policy.exclude?.length || policy.require?.length)]
  if (strange.length) return unkept(`its Access policy ${[...new Set(strange.map(policy => `"${policy.name}"`))].join(", ")} has rules other than emails and this account's members`)
  if (!emails.length && !members) return unkept("its Access application lets no one sign in")
  if (others.length !== 1) return unkept(`its Access application has ${others.length} policies for service tokens, not one`)
  return { emails: [...new Set(emails)], members }
}

export const without = (from: ReadonlyArray<string>, others: ReadonlyArray<string>) =>
  from.filter(email => !others.some(other => other.toLowerCase() === email.toLowerCase()))
export const emailList = (text: string | undefined) => (text ?? "").split(",").map(email => email.trim()).filter(Boolean)

/** Who this deploy lets in, once keepOperators settled it. */
export const wantedPeople = (env: Env): People => ({ emails: emailList(env.EFFECT_CI_OPERATOR_EMAILS), members: env.EFFECT_CI_MEMBERS === "1" })
/** What this setup's flags name: `--email`, and `--members` or `--no-members`. */
export const chosenPeople = (env: Env) => {
  const chosen = (env.EFFECT_CI_OPERATORS_CHOSEN ?? "").split(",")
  return { emails: chosen.includes("emails"), members: chosen.includes("members") }
}
const setupCommand = (name: string, flags: string) => `ci setup --name ${name} ${flags}`

/** Who may sign in, for this deploy: whoever may now, unless `ci setup` names others; on a new host, the
 * account's members and `you`. Any other list (the host's own, for its next deploy of itself) is from
 * before, and would let back in whoever was removed since. */
export const keepOperators = (env: Env, name: string, access: SignIn | undefined, you?: string): void => {
  const asked = emailList(env.EFFECT_CI_OPERATOR_EMAILS), chosen = chosenPeople(env)
  if (access && "unkept" in access && access.mfa) throw Error(`Can't keep who may sign in to ${name} as it is: ${access.unkept}, which a deploy would remove. Nothing was changed.\n` +
    "Set them on the Access application instead, where they stay, and remove them from the policy: Cloudflare dashboard > Zero Trust > Access controls > Applications.")
  if (chosen.emails && !asked.length) throw Error("--email needs an address: it names who may sign in. Nothing was changed.")
  if (access && "unkept" in access && !chosen.emails) throw Error(`Can't keep who may sign in to ${name} as it is: ${access.unkept}. Nothing was changed.\n` +
    `Undo that in the Cloudflare dashboard, or name everyone who may sign in:\n  ${setupCommand(name, `${access.members ? "--members " : ""}--email <address> --email <address>`)}`)
  // Never wider than it is, unless a flag says so: members had to meet the rules --email clears. A list
  // that isn't from setup's flags is a deploy's own, and is all of it.
  const members = chosen.members ? env.EFFECT_CI_MEMBERS === "1" : access ? "emails" in access && access.members : chosen.emails || !asked.length
  let emails: ReadonlyArray<string> = asked
  if (access && "emails" in access && !chosen.emails) {
    const gone = without(asked, access.emails), extra = asked.length ? without(access.emails, asked) : []
    if (gone.length || extra.length) console.error(`Who may sign in to ${name} was changed on Cloudflare, and stays that way: ${access.emails.join(", ")}${gone.length ? `; not let back in: ${gone.join(", ")}` : ""}`)
    emails = access.emails
  }
  // Beside members, `--email` is for people outside the account: naming one doesn't leave you out.
  if (you && (!emails.length && !members || (chosen.emails || !access) && members)) emails = [...emails, ...without([you], emails)]
  if (!emails.length && !members) throw Error(`That would let no one sign in to ${name}. Nothing was changed.\nName who may:\n  ${setupCommand(name, "--no-members --email <address>")}`)
  env.EFFECT_CI_OPERATOR_EMAILS = emails.join(",")
  env.EFFECT_CI_MEMBERS = members ? "1" : "0"
}

interface LoginMethod { readonly id: string; readonly type: string; readonly config?: { readonly restrict_to_account_members?: boolean } }
const methods = {
  cloudflare: { label: "Cloudflare login", body: { name: "Cloudflare", type: "cloudflare", config: { restrict_to_account_members: true } } },
  onetimepin: { label: "One-time PIN login, which emails a code", body: { name: "One-time PIN login", type: "onetimepin", config: {} } },
} as const

const cloudflareApi = async <T>({ token, accountId }: Login, path: string, body?: object): Promise<T> => {
  const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${accountId}${path}`, { headers: { authorization: `Bearer ${token}`, ...(body ? { "content-type": "application/json" } : {}) },
    ...(body ? { method: "POST", body: JSON.stringify(body) } : {}) })
  if (!response.ok) throw Error(`Cloudflare API ${path.split("?")[0]} failed with HTTP ${response.status}`)
  return ((await response.json()) as { result: T }).result
}

/** The emails of the account's members. An invitation nobody accepted isn't one. */
const accountMembers = async (login: Login): Promise<ReadonlyArray<string>> => {
  const members: string[] = []
  for (let page = 1, size = 50; size === 50; page++) {
    const found = await cloudflareApi<ReadonlyArray<{ status?: string; email?: string; user?: { email?: string } }>>(login, `/members?per_page=50&page=${page}`)
    members.push(...found.filter(member => member.status === "accepted").flatMap(member => member.email ?? member.user?.email ?? []))
    size = found.length
  }
  return members
}

interface Blocked {
  /** The members, for want of the Cloudflare login. */
  readonly members: boolean
  /** Those of `emails` no login lets in. */
  readonly emails: ReadonlyArray<string>
  /** The account has this login: the host's application doesn't offer it. */
  readonly has: (type: keyof typeof methods) => boolean
  /** The host's application names its logins: one the account adds isn't offered there. */
  readonly chooses: boolean
}
/** Who of `people` has no login to sign in with. An application offers all of the account's, unless it names some. */
const blockedPeople = async (login: Login, name: string, people: People): Promise<Blocked> => {
  const [all, applications] = await Promise.all([
    cloudflareApi<ReadonlyArray<LoginMethod>>(login, "/access/identity_providers?per_page=1000"),
    cloudflareApi<ReadonlyArray<{ name?: string; allowed_idps?: ReadonlyArray<string> }>>(login, "/access/apps?per_page=1000")])
  const only = applications.find(application => application.name === name)?.allowed_idps
  const offered = all.filter(method => !only?.length || only.includes(method.id))
  const forMembers = offered.every(method => method.type === "cloudflare" && method.config?.restrict_to_account_members)
  return { members: people.members && !offered.some(method => method.type === "cloudflare"), has: type => all.some(method => method.type === type), chooses: !!only?.length,
    emails: people.emails.length && forMembers ? without(people.emails, offered.length ? await accountMembers(login) : []) : [] }
}

/** Asks a person at a terminal. */
export type Ask = (question: string) => Promise<boolean>

/** Adds a login after a yes. Every Access application of the account gets it, so never unasked. */
const addLogin = async (login: Login, type: keyof typeof methods, why: string, ask: Ask): Promise<boolean> => {
  if (!await ask(`${why}: that needs the ${methods[type].label}.\nAdd it to this Cloudflare account? Its other Access applications that don't choose their logins will offer it too.`)) return false
  try { await cloudflareApi(login, "/access/identity_providers", methods[type].body) }
  catch (error) { console.error(`The ${methods[type].label} wasn't added: ${error instanceof Error ? error.message : String(error)}`); return false }
  console.error(`Added the ${methods[type].label}, to this account.`)
  return true
}

/** Offers to add the logins `people` lack. */
const offerLogins = async (login: Login, name: string, people: People, ask: Ask | undefined): Promise<Blocked> => {
  let blocked = await blockedPeople(login, name, people)
  for (const [type, who] of [["cloudflare", () => blocked.members && "This account's members"], ["onetimepin", () => blocked.emails.length > 0 && blocked.emails.join(", ")]] as const) {
    const waiting = who()
    if (!waiting || !ask || blocked.has(type)) continue
    if (await addLogin(login, type, `${waiting} can't sign in yet`, ask)) blocked = await blockedPeople(login, name, people)
  }
  return blocked
}

/** A host with a list of emails: those of them in the account may sign in with Cloudflare too, instead of a code.
 * The list stays as it is, and a check that fails holds nothing up. */
const offerCloudflare = async (login: Login, name: string, emails: ReadonlyArray<string>, ask: Ask): Promise<void> => {
  const blocked = await blockedPeople(login, name, { emails: [], members: true }).catch(() => undefined)
  if (!blocked?.members || blocked.has("cloudflare") || blocked.chooses) return
  const outside = without(emails, await accountMembers(login).catch(() => [])), inside = without(emails, outside)
  if (inside.length) await addLogin(login, "cloudflare", `${inside.join(", ")} can't sign in with Cloudflare yet`, ask)
}

const howToAdd = (type: keyof typeof methods, name: string, blocked: Blocked) => blocked.has(type)
  ? `${name}'s Access application doesn't offer the ${methods[type].label}. Turn it on there: Cloudflare dashboard > Zero Trust > Access controls > Applications.`
  : `Add the ${methods[type].label} (setup offers to, in a terminal):\n  cf zero-trust identity-providers create --body '${JSON.stringify(methods[type].body)}'`

/** Before a deploy: the logins the people it newly lets in need. A new host whose members couldn't sign in is
 * for `you` only. `true` when only the deploy makes the account's Zero Trust organization: asked after it. */
export const prepareLogins = async (login: Login, name: string, env: Env, access: SignIn | undefined, options: { readonly ask?: Ask | undefined; readonly plan?: boolean } = {}): Promise<boolean> => {
  const chosen = chosenPeople(env), people = wantedPeople(env)
  if (access && !chosen.emails && !chosen.members) {
    if (options.ask && !options.plan && "emails" in access && !access.members) await offerCloudflare(login, name, access.emails, options.ask)
    return false
  }
  const organization = await fetch(`https://api.cloudflare.com/client/v4/accounts/${login.accountId}/access/organizations`, { headers: { authorization: `Bearer ${login.token}` } })
  if (organization.status === 404) return true
  let blocked: Blocked | undefined, unreadable: string | undefined
  try { blocked = await offerLogins(login, name, people, options.plan ? undefined : options.ask) }
  catch (error) { unreadable = error instanceof Error ? error.message : String(error) }
  if (!people.members || (blocked && !blocked.members)) return false
  const why = blocked ? `This account's members can't sign in yet. ${howToAdd("cloudflare", name, blocked)}` : `Couldn't check that this account's members have a way to sign in: ${unreadable}.`
  if (chosen.members) throw Error(`${why}\nNothing else was changed.`)
  if (access) return false
  if (!people.emails.length) throw Error(`${why}\nNothing was deployed. Or name who may sign in: ${setupCommand(name, "--no-members --email <address>")}`)
  env.EFFECT_CI_MEMBERS = "0"
  console.error(`${why}\nSo ${name} ${options.plan ? "would let" : "lets"} in only ${people.emails.join(", ")}. To let the members in later: ${setupCommand(name, "--members")}`)
  return false
}

/** After a deploy that names who may sign in, or a new host's: says who can only once Cloudflare says so too, and
 * throws when it doesn't. `plan`: nothing was deployed. */
export const confirmOperators = async (login: Login, name: string, env: Env, before: SignIn | undefined, options: { readonly plan?: boolean; readonly wait?: number; readonly ask?: Ask | undefined } = {}): Promise<void> => {
  const chosen = chosenPeople(env), people = wantedPeople(env)
  if (before && !chosen.emails && !chosen.members) return
  let now: SignIn = { unkept: "it couldn't be read", members: false }
  const same = () => "emails" in now && now.members === people.members && !without(people.emails, now.emails).length && !without(now.emails, people.emails).length
  for (let attempt = 0; !options.plan && attempt < 5 && !same(); attempt++) {
    if (attempt) await new Promise(resolve => setTimeout(resolve, options.wait ?? 2000))
    now = (await liveHost(login, name, { EFFECT_CI_MAX_RUNS: "1", EFFECT_CI_WORKSPACE_IMAGE: "1" }).catch(() => undefined))?.access ?? now
  }
  if (!options.plan && !same()) {
    const wrong = "unkept" in now ? [now.unkept] : [...(now.members === people.members ? [] : [`this account's members still ${now.members ? "can" : "can't"}`]),
      ...without(now.emails, people.emails).map(email => `${email} still can`), ...without(people.emails, now.emails).map(email => `${email} still can't`)]
    throw Error(`The host was deployed, but who may sign in to ${name} is not what you asked for: ${wrong.join(", ")}. Run the same command again, or change it in the Cloudflare dashboard.`)
  }

  const blocked = await offerLogins(login, name, people, options.ask).catch((error: unknown) => {
    console.error(`Couldn't check that everyone has a way to sign in to ${name}: ${error instanceof Error ? error.message : String(error)}`)
    return undefined
  })
  // Nobody is reported as let in who has no way to sign in.
  const emails = without(people.emails, blocked?.emails ?? []), members = people.members && !blocked?.members
  const everyone = (own: boolean, list: ReadonlyArray<string>) => [...(own ? ["every member of this Cloudflare account"] : []), ...list]
  const listed = before && "emails" in before ? before : undefined
  const added = listed ? everyone(members && !listed.members, without(emails, listed.emails)) : []
  const removed = listed ? everyone(listed.members && !people.members, without(listed.emails, people.emails)) : []
  if (!listed || added.length || removed.length) {
    const can = everyone(members, emails)
    console.error(`Who may sign in to ${name} ${options.plan ? "would become" : "is now"}: ${can.join(", ") || "no one yet"}${added.length ? `; added ${added.join(", ")}` : ""}` +
      `${removed.length ? `; removed ${removed.join(", ")} (a session they already have ends within 24 hours)` : ""}${before && "unkept" in before ? ` (before, ${before.unkept})` : ""}`)
  }
  if (members && !listed?.members) console.error(`A member may push whatever their role in the account. To let in only people you name: ${setupCommand(name, "--no-members")}`)
  if (!before && members) console.error(`Someone outside the account can sign in with a code by email, once you name them: ${setupCommand(name, "--email <address>")}`)
  if (blocked?.members) console.error(`On the list, but not able to sign in yet: this account's members. ${howToAdd("cloudflare", name, blocked)}`)
  if (blocked?.emails.length) console.error(`On the list, but not able to sign in yet: ${blocked.emails.join(", ")}. ${name} offers no login for people outside this Cloudflare account.\n` +
    `Invite them to the account, or: ${howToAdd("onetimepin", name, blocked)}`)
}
